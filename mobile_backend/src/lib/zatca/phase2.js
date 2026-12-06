// ─────────────────────────────────────────────────────────────────────────────
// ZATCA Phase 2 ("integration"): signed UBL 2.1 XML invoices reported to the
// Fatoora platform. Own implementation, no third-party ZATCA library.
//
//  • keys + CSR      → onboarding (compliance CSID with the taxpayer's OTP,
//                       compliance checks, then production CSID)
//  • buildInvoice    → simplified tax invoice / credit note / debit note XML
//  • signInvoice     → invoice hash, ECDSA signature, XAdES, phase-2 QR
//  • api             → compliance, compliance/invoices, production/csids,
//                       invoices/reporting/single
//
// The XML is written already in canonical form with no whitespace between
// elements, so the hash ZATCA recomputes (C14N 1.1 after removing the
// UBLExtensions, Signature and QR parts) equals sha256 of our own string.
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'crypto';
import * as D from './der.js';

export const ENVS = {
  sandbox:    { base: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal', template: 'TSTZATCA-Code-Signing' },
  simulation: { base: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation',       template: 'PREZATCA-Code-Signing' },
  production: { base: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core',             template: 'ZATCA-Code-Signing' },
};
// base64(hex(sha256("0"))) — the "previous invoice hash" of the first invoice.
export const FIRST_PIH = 'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==';

// ── keys & CSR ───────────────────────────────────────────────────────────────
export function newPrivateKey() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' });
}
const rdn = (o, v, enc = D.utf8) => D.set(D.seq(D.oid(o), enc(v)));
/** ZATCA CSR (PEM). invoiceTypes '0100' = simplified only, '1100' = standard + simplified. */
export function buildCsr({ privateKeyPem, env = 'production', commonName, orgName, branchName, vatNumber, egsSerial, address, industry, invoiceTypes = '0100' }) {
  const key = crypto.createPrivateKey(privateKeyPem);
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const subject = D.seq(rdn('2.5.4.6', 'SA', D.printable), rdn('2.5.4.10', orgName), rdn('2.5.4.11', branchName), rdn('2.5.4.3', commonName));
  const dirName = D.seq(
    rdn('2.5.4.4', egsSerial),                         // SN: 1-Solution|2-Model|3-Serial
    rdn('0.9.2342.19200300.100.1.1', vatNumber),       // UID: VAT number
    rdn('2.5.4.12', invoiceTypes),                     // title: invoice types
    rdn('2.5.4.26', address),                          // registeredAddress
    rdn('2.5.4.15', industry),                         // businessCategory
  );
  const exts = D.seq(
    D.seq(D.oid('1.3.6.1.4.1.311.20.2'), D.octet(D.utf8(ENVS[env].template))),
    D.seq(D.oid('2.5.29.17'), D.octet(D.seq(D.ctx(4, dirName)))),
  );
  const attrs = D.ctx(0, D.seq(D.oid('1.2.840.113549.1.9.14'), D.set(exts)));
  const info = D.seq(D.int(0), subject, spki, attrs);
  const sig = crypto.sign('sha256', info, key);
  const der = D.seq(info, D.seq(D.oid('1.2.840.10045.4.3.2')), D.bitString(sig));
  return `-----BEGIN CERTIFICATE REQUEST-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE REQUEST-----\n`;
}

// ── certificate details ──────────────────────────────────────────────────────
/** certB64 = base64 DER body (what ZATCA's binarySecurityToken decodes to). */
export function certInfo(certB64) {
  const der = Buffer.from(certB64, 'base64');
  const x = new crypto.X509Certificate(der);
  const top = D.read(der, 0); const [, , sigEl] = D.children(der, top);
  return {
    hash: Buffer.from(crypto.createHash('sha256').update(certB64).digest('hex')).toString('base64'),
    issuer: x.issuer.split('\n').reverse().join(', '),
    serial: BigInt(`0x${x.serialNumber}`).toString(10),
    publicKey: x.publicKey.export({ type: 'spki', format: 'der' }),
    signature: der.subarray(sigEl.start + 1, sigEl.end), // BIT STRING minus unused-bits byte
  };
}

// ── XML ──────────────────────────────────────────────────────────────────────
const x = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const m = (n) => r2(n).toFixed(2);
const amt = (tag, n) => `<cbc:${tag} currencyID="SAR">${m(n)}</cbc:${tag}>`;
const VAT_CAT = '<cac:TaxCategory><cbc:ID schemeAgencyID="6" schemeID="UN/ECE 5305">S</cbc:ID><cbc:Percent>15.00</cbc:Percent><cac:TaxScheme><cbc:ID schemeAgencyID="6" schemeID="UN/ECE 5153">VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory>';
export const PAYMENT_CODE = { cash: '10', transfer: '42', card: '48', wallet: '10', credit: '30' };
const TYPE = { invoice: '388', credit: '381', debit: '383' };

/**
 * Work out ZATCA totals from line prices. `inclusive` = prices already contain
 * 15% VAT (how most shops price); otherwise prices are before VAT. Each line's
 * tax-exclusive amount is rounded to halalas and VAT is 15% of the taxable
 * total, so the XML always adds up exactly. Use these numbers on the receipt.
 */
export function computeTotals(lines, discount = 0, inclusive = true) {
  const k = inclusive ? 1.15 : 1;
  const out = lines.map((l) => {
    const unitEx = r2(Number(l.unitPrice) / k);
    const lineEx = r2(unitEx * Number(l.quantity));
    const vat = r2(lineEx * 0.15);
    return { ...l, unitEx, lineEx, vat };
  });
  const lineTotal = r2(out.reduce((s, l) => s + l.lineEx, 0));
  const allowance = Math.min(lineTotal, r2((Number(discount) || 0) / k));
  const taxable = r2(lineTotal - allowance);
  const vat = r2(taxable * 0.15);
  const total = r2(taxable + vat);
  // Inclusive prices: keep what the customer pays exactly (e.g. 150.00, not
  // 149.99) using ZATCA's PayableRoundingAmount for the halala difference.
  const sticker = inclusive ? r2(lines.reduce((s, l) => s + Number(l.unitPrice) * Number(l.quantity), 0) - Math.min(Number(discount) || 0, Infinity)) : total;
  const rounding = Math.abs(sticker - total) <= 0.1 ? r2(sticker - total) : 0;
  return { lines: out, lineTotal, allowance, taxable, vat, total, rounding, payable: r2(total + rounding) };
}

/**
 * Unsigned invoice parts. Returns { head, tail } so the signature block and QR
 * can be slotted in without touching the hashed bytes.
 */
export function buildInvoice({ kind = 'invoice', number, uuid, issuedAt, icv, pih, seller, lines, discount = 0, inclusive = true, paymentMethod = 'cash', refNumber, reason }) {
  const t = computeTotals(lines, discount, inclusive);
  const iso = new Date(issuedAt).toISOString();
  const date = iso.slice(0, 10); const time = iso.slice(11, 19);
  const ns = 'xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"';
  const top = `<cbc:ProfileID>reporting:1.0</cbc:ProfileID><cbc:ID>${x(number)}</cbc:ID><cbc:UUID>${uuid}</cbc:UUID><cbc:IssueDate>${date}</cbc:IssueDate><cbc:IssueTime>${time}</cbc:IssueTime><cbc:InvoiceTypeCode name="0200000">${TYPE[kind]}</cbc:InvoiceTypeCode><cbc:DocumentCurrencyCode>SAR</cbc:DocumentCurrencyCode><cbc:TaxCurrencyCode>SAR</cbc:TaxCurrencyCode>`
    + (kind !== 'invoice' ? `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${x(refNumber)}</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>` : '')
    + `<cac:AdditionalDocumentReference><cbc:ID>ICV</cbc:ID><cbc:UUID>${icv}</cbc:UUID></cac:AdditionalDocumentReference>`
    + `<cac:AdditionalDocumentReference><cbc:ID>PIH</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${pih}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference>`;
  const s = seller;
  const rest = '<cac:AccountingSupplierParty><cac:Party>'
    + `<cac:PartyIdentification><cbc:ID schemeID="CRN">${x(s.crNumber)}</cbc:ID></cac:PartyIdentification>`
    + `<cac:PostalAddress><cbc:StreetName>${x(s.street)}</cbc:StreetName><cbc:BuildingNumber>${x(s.buildingNo)}</cbc:BuildingNumber><cbc:CitySubdivisionName>${x(s.district)}</cbc:CitySubdivisionName><cbc:CityName>${x(s.city)}</cbc:CityName><cbc:PostalZone>${x(s.postalCode)}</cbc:PostalZone><cac:Country><cbc:IdentificationCode>SA</cbc:IdentificationCode></cac:Country></cac:PostalAddress>`
    + `<cac:PartyTaxScheme><cbc:CompanyID>${x(s.vatNumber)}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>`
    + `<cac:PartyLegalEntity><cbc:RegistrationName>${x(s.name)}</cbc:RegistrationName></cac:PartyLegalEntity>`
    + '</cac:Party></cac:AccountingSupplierParty><cac:AccountingCustomerParty></cac:AccountingCustomerParty>'
    + `<cac:PaymentMeans><cbc:PaymentMeansCode>${PAYMENT_CODE[paymentMethod] || '10'}</cbc:PaymentMeansCode>${kind !== 'invoice' ? `<cbc:InstructionNote>${x(reason || 'Cancelled')}</cbc:InstructionNote>` : ''}</cac:PaymentMeans>`
    + (t.allowance > 0 ? `<cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator><cbc:AllowanceChargeReason>discount</cbc:AllowanceChargeReason>${amt('Amount', t.allowance)}${VAT_CAT}</cac:AllowanceCharge>` : '')
    + `<cac:TaxTotal>${amt('TaxAmount', t.vat)}</cac:TaxTotal>`
    + `<cac:TaxTotal>${amt('TaxAmount', t.vat)}<cac:TaxSubtotal>${amt('TaxableAmount', t.taxable)}${amt('TaxAmount', t.vat)}${VAT_CAT}</cac:TaxSubtotal></cac:TaxTotal>`
    + `<cac:LegalMonetaryTotal>${amt('LineExtensionAmount', t.lineTotal)}${amt('TaxExclusiveAmount', t.taxable)}${amt('TaxInclusiveAmount', t.total)}${amt('AllowanceTotalAmount', t.allowance)}${amt('PrepaidAmount', 0)}${t.rounding ? amt('PayableRoundingAmount', t.rounding) : ''}${amt('PayableAmount', t.payable)}</cac:LegalMonetaryTotal>`
    + t.lines.map((l, i) => `<cac:InvoiceLine><cbc:ID>${i + 1}</cbc:ID><cbc:InvoicedQuantity unitCode="PCE">${Number(l.quantity).toFixed(6)}</cbc:InvoicedQuantity>${amt('LineExtensionAmount', l.lineEx)}<cac:TaxTotal>${amt('TaxAmount', l.vat)}${amt('RoundingAmount', l.lineEx + l.vat)}</cac:TaxTotal><cac:Item><cbc:Name>${x(l.name)}</cbc:Name><cac:ClassifiedTaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>15.00</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:ClassifiedTaxCategory></cac:Item><cac:Price>${amt('PriceAmount', l.unitEx)}</cac:Price></cac:InvoiceLine>`).join('');
  return { ns, top, rest, totals: t, date, time };
}

// ── signing ──────────────────────────────────────────────────────────────────
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const XADES = 'http://uri.etsi.org/01903/v1.3.2#';
const SHA = 'http://www.w3.org/2001/04/xmlenc#sha256';
const signedProps = ({ time, certHash, issuer, serial }, forDigest) => {
  const d = forDigest ? ` xmlns:ds="${DS}"` : '';
  const open = forDigest ? `<xades:SignedProperties xmlns:xades="${XADES}" Id="xadesSignedProperties">` : '<xades:SignedProperties Id="xadesSignedProperties">';
  const dm = forDigest ? `<ds:DigestMethod${d} Algorithm="${SHA}"/>` : `<ds:DigestMethod Algorithm="${SHA}"></ds:DigestMethod>`;
  return `${open}<xades:SignedSignatureProperties><xades:SigningTime>${time}</xades:SigningTime><xades:SigningCertificate><xades:Cert><xades:CertDigest>${dm}<ds:DigestValue${d}>${certHash}</ds:DigestValue></xades:CertDigest><xades:IssuerSerial><ds:X509IssuerName${d}>${x(issuer)}</ds:X509IssuerName><ds:X509SerialNumber${d}>${serial}</ds:X509SerialNumber></xades:IssuerSerial></xades:Cert></xades:SigningCertificate></xades:SignedSignatureProperties></xades:SignedProperties>`;
};
function tlvQr(values) {
  return Buffer.concat(values.map((v, i) => {
    const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    if (b.length > 255) throw new Error(`QR tag ${i + 1} too long`);
    return Buffer.concat([Buffer.from([i + 1, b.length]), b]);
  })).toString('base64');
}

/** Sign built parts → { xml (full signed document), hash, qr, signature }. */
export function signInvoice(parts, { privateKeyPem, certB64, sellerName, vatNumber, signingTime = new Date() }) {
  const { ns, top, rest, totals, date, time } = parts;
  const pure = `<Invoice ${ns}>${top}${rest}</Invoice>`;                    // what ZATCA hashes
  const hashBuf = crypto.createHash('sha256').update(pure, 'utf8').digest();
  const hash = hashBuf.toString('base64');
  const key = crypto.createPrivateKey(privateKeyPem);
  const signature = crypto.sign('sha256', hashBuf, key).toString('base64');
  const ci = certInfo(certB64);
  const sp = { time: new Date(signingTime).toISOString().slice(0, 19), certHash: ci.hash, issuer: ci.issuer, serial: ci.serial };
  const spHash = Buffer.from(crypto.createHash('sha256').update(signedProps(sp, true), 'utf8').digest('hex')).toString('base64');
  const qr = tlvQr([sellerName, vatNumber, `${date}T${time}`, totals.payable.toFixed(2), totals.vat.toFixed(2), hash, signature, ci.publicKey, ci.signature]);
  const ext = '<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI><ext:ExtensionContent>'
    + '<sig:UBLDocumentSignatures xmlns:sac="urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2" xmlns:sbc="urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2" xmlns:sig="urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2">'
    + '<sac:SignatureInformation><cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID><sbc:ReferencedSignatureID>urn:oasis:names:specification:ubl:signature:Invoice</sbc:ReferencedSignatureID>'
    + `<ds:Signature xmlns:ds="${DS}" Id="signature"><ds:SignedInfo><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2006/12/xml-c14n11"></ds:CanonicalizationMethod><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"></ds:SignatureMethod>`
    + '<ds:Reference Id="invoiceSignedData" URI=""><ds:Transforms>'
    + '<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116"><ds:XPath>not(//ancestor-or-self::ext:UBLExtensions)</ds:XPath></ds:Transform>'
    + '<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116"><ds:XPath>not(//ancestor-or-self::cac:Signature)</ds:XPath></ds:Transform>'
    + '<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116"><ds:XPath>not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID=\'QR\'])</ds:XPath></ds:Transform>'
    + '<ds:Transform Algorithm="http://www.w3.org/2006/12/xml-c14n11"></ds:Transform></ds:Transforms>'
    + `<ds:DigestMethod Algorithm="${SHA}"></ds:DigestMethod><ds:DigestValue>${hash}</ds:DigestValue></ds:Reference>`
    + `<ds:Reference Type="http://www.w3.org/2000/09/xmldsig#SignatureProperties" URI="#xadesSignedProperties"><ds:DigestMethod Algorithm="${SHA}"></ds:DigestMethod><ds:DigestValue>${spHash}</ds:DigestValue></ds:Reference></ds:SignedInfo>`
    + `<ds:SignatureValue>${signature}</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certB64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>`
    + `<ds:Object><xades:QualifyingProperties xmlns:xades="${XADES}" Target="signature">${signedProps(sp, false)}</xades:QualifyingProperties></ds:Object></ds:Signature>`
    + '</sac:SignatureInformation></sig:UBLDocumentSignatures></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>';
  const qrRef = `<cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${qr}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference>`;
  const sigRef = '<cac:Signature><cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID><cbc:SignatureMethod>urn:oasis:names:specification:ubl:dsig:enveloped:xades</cbc:SignatureMethod></cac:Signature>';
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<Invoice ${ns}>${ext}${top}${qrRef}${sigRef}${rest}</Invoice>`;
  return { xml, hash, qr, signature };
}

// ── Fatoora API ──────────────────────────────────────────────────────────────
async function call(env, path, { body, headers = {}, auth } = {}) {
  const h = { 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Version': 'V2', 'Accept-Language': 'en', ...headers };
  if (auth) h.Authorization = `Basic ${Buffer.from(`${auth.token}:${auth.secret}`).toString('base64')}`;
  for (let attempt = 1; ; attempt++) {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 30000);
    try {
      const r = await fetch(ENVS[env].base + path, { method: 'POST', headers: h, body: JSON.stringify(body), signal: ctl.signal });
      const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
      if (r.status >= 500 && attempt < 3) continue;
      return { status: r.status, data };
    } catch (e) {
      // Network hiccup: retry (ZATCA treats a resent identical invoice as the same one).
      if (attempt >= 3) return { status: 0, data: { networkError: e.cause?.code || e.message } };
      await new Promise((ok) => setTimeout(ok, 1500 * attempt));
    } finally { clearTimeout(timer); }
  }
}
/** token = binarySecurityToken (base64 of the base64 cert body). */
export const api = {
  complianceCsid: (env, csrPem, otp) => call(env, '/compliance', { body: { csr: Buffer.from(csrPem).toString('base64') }, headers: { OTP: String(otp) } }),
  complianceCheck: (env, auth, { xml, hash, uuid }) => call(env, '/compliance/invoices', { auth, body: { invoiceHash: hash, uuid, invoice: Buffer.from(xml).toString('base64') } }),
  productionCsid: (env, auth, requestId) => call(env, '/production/csids', { auth, body: { compliance_request_id: String(requestId) } }),
  report: (env, auth, { xml, hash, uuid }) => call(env, '/invoices/reporting/single', { auth, headers: { 'Clearance-Status': '0' }, body: { invoiceHash: hash, uuid, invoice: Buffer.from(xml).toString('base64') } }),
};
export const tokenToCert = (binarySecurityToken) => Buffer.from(binarySecurityToken, 'base64').toString('utf8');
