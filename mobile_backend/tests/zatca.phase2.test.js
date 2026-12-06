import crypto from 'crypto';
import * as Z from '../src/lib/zatca/phase2.js';
import * as D from '../src/lib/zatca/der.js';

// Self-signed secp256k1 test certificate (stand-in for ZATCA's CSID), built with our DER helpers.
function testCert(privateKeyPem) {
  const key = crypto.createPrivateKey(privateKeyPem);
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const name = D.seq(D.set(D.seq(D.oid('2.5.4.3'), D.utf8('Test CA'))));
  const t = (s) => D.tlv(0x17, Buffer.from(s));
  const tbs = D.seq(D.ctx(0, D.int(2)), D.tlv(0x02, Buffer.from([0x01, 0x23])), D.seq(D.oid('1.2.840.10045.4.3.2')), name, D.seq(t('260101000000Z'), t('310101000000Z')), name, spki);
  const sig = crypto.sign('sha256', tbs, key);
  return D.seq(tbs, D.seq(D.oid('1.2.840.10045.4.3.2')), D.bitString(sig)).toString('base64');
}
const qrTags = (b64) => { const b = Buffer.from(b64, 'base64'); const o = {}; for (let i = 0; i < b.length;) { o[b[i]] = b.subarray(i + 2, i + 2 + b[i + 1]); i += 2 + b[i + 1]; } return o; };
const seller = { name: 'عيادة الرفق بالحيوان', vatNumber: '399999999900003', crNumber: '1010010000', street: 'King Fahd Rd', buildingNo: '1234', district: 'Al Olaya', city: 'Riyadh', postalCode: '12211' };

describe('ZATCA phase 2', () => {
  const key = Z.newPrivateKey();
  const certB64 = testCert(key);

  test('CSR is a valid self-signed request with ZATCA fields', () => {
    const pem = Z.buildCsr({ privateKeyPem: key, env: 'sandbox', commonName: 'XV-1', orgName: 'Clinic', branchName: 'Main', vatNumber: seller.vatNumber, egsSerial: '1-A|2-B|3-C', address: '1 Rd, Riyadh', industry: 'Veterinary' });
    const der = Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64');
    const top = D.read(der); const [info, , sigEl] = D.children(der, top);
    const ok = crypto.verify('sha256', der.subarray(info.start - (info.start - (der.indexOf(0x30, top.start))), info.end), crypto.createPublicKey(key), der.subarray(sigEl.start + 1, sigEl.end));
    expect(ok).toBe(true);
    expect(der.includes(Buffer.from('TSTZATCA-Code-Signing'))).toBe(true);
    expect(der.includes(Buffer.from(seller.vatNumber))).toBe(true);
  });

  test('totals add up for inclusive and exclusive prices', () => {
    const inc = Z.computeTotals([{ name: 'a', quantity: 2, unitPrice: 45.5 }, { name: 'b', quantity: 1, unitPrice: 80 }], 5, true);
    expect(inc.total).toBeCloseTo(inc.taxable + inc.vat, 2);
    expect(inc.payable).toBe(166);
    expect(Math.abs(inc.total - (171 - 5))).toBeLessThanOrEqual(0.05);
    const exc = Z.computeTotals([{ name: 'a', quantity: 1, unitPrice: 100 }], 0, false);
    expect(exc).toMatchObject({ taxable: 100, vat: 15, total: 115 });
  });

  test('signed invoice: hash, signature and 9-tag QR are consistent', () => {
    const parts = Z.buildInvoice({ kind: 'credit', number: '7', uuid: crypto.randomUUID(), issuedAt: '2026-12-06T09:30:00Z', icv: 3, pih: Z.FIRST_PIH, seller, lines: [{ name: 'Vaccine <rabies> & exam', quantity: 1, unitPrice: 150 }], refNumber: '5', reason: 'Returned' });
    const s = Z.signInvoice(parts, { privateKeyPem: key, certB64, sellerName: seller.name, vatNumber: seller.vatNumber });
    // hash = sha256 of the document without signature, QR and Signature parts
    const pure = s.xml.replace(/^<\?xml[^>]*>\n/, '').replace(/<ext:UBLExtensions>.*<\/ext:UBLExtensions>/, '')
      .replace(/<cac:AdditionalDocumentReference><cbc:ID>QR<\/cbc:ID>.*?<\/cac:AdditionalDocumentReference>/, '').replace(/<cac:Signature>.*?<\/cac:Signature>/, '');
    expect(crypto.createHash('sha256').update(pure).digest('base64')).toBe(s.hash);
    expect(crypto.verify('sha256', Buffer.from(s.hash, 'base64'), crypto.createPublicKey(key), Buffer.from(s.signature, 'base64'))).toBe(true);
    const q = qrTags(s.qr);
    expect(Object.keys(q)).toHaveLength(9);
    expect(q[1].toString()).toBe(seller.name);
    expect(q[3].toString()).toBe('2026-12-06T09:30:00');
    expect(q[4].toString()).toBe('150.00');
    expect(q[6].toString()).toBe(s.hash);
    expect(s.xml).toContain('<cbc:InvoiceTypeCode name="0200000">381</cbc:InvoiceTypeCode>');
    expect(s.xml).toContain('Vaccine &lt;rabies&gt; &amp; exam');
    expect(s.xml).toContain(`<ds:X509Certificate>${certB64}</ds:X509Certificate>`);
  });
});
