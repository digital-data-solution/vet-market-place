// ─────────────────────────────────────────────────────────────────────────────
// ZATCA Phase 2 for a business: its e-invoicing "device" (EGS unit), one-step
// onboarding with the OTP from the Fatoora portal, chained signing of every
// invoice / credit note, and reporting to ZATCA (with automatic retries —
// simplified invoices must reach ZATCA within 24 hours).
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'crypto';
import mongoose from 'mongoose';
import * as Z from './phase2.js';
import logger from '../logger.js';

const deviceSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  env: { type: String, enum: ['sandbox', 'simulation', 'production'], default: 'production' },
  status: { type: String, enum: ['none', 'active', 'failed'], default: 'none' },
  egsSerial: String,
  keyEnc: { type: String, select: false },          // AES-256-GCM encrypted private key
  certB64: { type: String, select: false },         // production CSID certificate (base64 DER)
  token: { type: String, select: false },           // binarySecurityToken
  secretEnc: { type: String, select: false },
  icv: { type: Number, default: 0 },                 // invoice counter value
  lastHash: { type: String, default: null },         // previous invoice hash (PIH)
  certExpiresAt: Date,
  onboardedAt: Date,
  lastError: String,
}, { timestamps: true });
export const ZatcaDevice = mongoose.models.ZatcaDevice || mongoose.model('ZatcaDevice', deviceSchema);

// ── secrets at rest ──────────────────────────────────────────────────────────
const encKey = () => crypto.createHash('sha256').update(`zatca:${process.env.ZATCA_KEY_SECRET || process.env.JWT_SECRET || 'dev-only'}`).digest();
const enc = (plain) => {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
};
const dec = (str) => {
  const [iv, tag, body] = str.split('.').map((b) => Buffer.from(b, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString('utf8');
};

/** Seller block for the XML from the business profile. */
export function sellerFrom(profile) {
  const z = profile?.zatca || {};
  return { name: z.sellerNameAr || profile?.headerName, vatNumber: profile?.tax?.number, crNumber: z.crNumber, street: z.street, buildingNo: z.buildingNo, district: z.district, city: z.city, postalCode: z.postalCode };
}
/** What phase 2 needs on top of phase 1 (empty = ready). */
export function phase2Missing(profile) {
  const s = sellerFrom(profile); const miss = [];
  if (!/^\d{10}$/.test(String(s.crNumber || ''))) miss.push('Commercial registration (CR) number — 10 digits');
  if (!/^\d{4}$/.test(String(s.buildingNo || ''))) miss.push('Building number — 4 digits');
  if (!/^\d{5}$/.test(String(s.postalCode || ''))) miss.push('Postal code — 5 digits');
  if (!s.street) miss.push('Street'); if (!s.district) miss.push('District'); if (!s.city) miss.push('City');
  return miss;
}

const firstMsg = (data) => {
  const v = data?.validationResults || {};
  const m = [...(v.errorMessages || []), ...(v.warningMessages || [])][0];
  return m ? `${m.code}: ${m.message}` : (data?.dispositionMessage || data?.message || data?.errors?.[0]?.message || data?.networkError || JSON.stringify(data || {}).slice(0, 200));
};

/**
 * Onboard: new key → CSR → compliance CSID (OTP) → compliance checks for
 * invoice, credit and debit notes → production CSID. Returns { ok, message }.
 */
export async function onboard(ownerId, profile, { otp, env = 'production' }) {
  const seller = sellerFrom(profile);
  const egsUuid = crypto.randomUUID();
  const egsSerial = `1-XpressVet|2-BusinessSuite|3-${egsUuid}`;
  const privateKeyPem = Z.newPrivateKey();
  const csr = Z.buildCsr({
    privateKeyPem, env, commonName: `XV-${String(ownerId).slice(-8)}`, orgName: seller.name, branchName: profile?.headerName || seller.name,
    vatNumber: seller.vatNumber, egsSerial, address: `${seller.buildingNo} ${seller.street}, ${seller.city}`, industry: 'Veterinary',
  });
  const fail = async (step, data) => {
    const message = `${step}: ${firstMsg(data)}`;
    await ZatcaDevice.updateOne({ owner: ownerId }, { $set: { status: 'failed', lastError: message, env } }, { upsert: true });
    return { ok: false, message };
  };
  const c = await Z.api.complianceCsid(env, csr, otp);
  if (c.status !== 200 || !c.data?.binarySecurityToken) return fail('OTP / certificate request was refused', c.data);
  const cAuth = { token: c.data.binarySecurityToken, secret: c.data.secret };
  const cCert = Z.tokenToCert(c.data.binarySecurityToken);
  // ZATCA's required test documents, chained like real ones.
  let pih = Z.FIRST_PIH;
  const sample = [{ name: 'Compliance test item', quantity: 1, unitPrice: 115 }];
  for (const [i, kind] of ['invoice', 'credit', 'debit'].entries()) {
    const uuid = crypto.randomUUID();
    const parts = Z.buildInvoice({ kind, number: `TEST-${i + 1}`, uuid, issuedAt: new Date(), icv: i + 1, pih, seller, lines: sample, refNumber: 'TEST-1', reason: 'Compliance test' });
    const s = Z.signInvoice(parts, { privateKeyPem, certB64: cCert, sellerName: seller.name, vatNumber: seller.vatNumber });
    const r = await Z.api.complianceCheck(env, cAuth, { xml: s.xml, hash: s.hash, uuid });
    if (r.status !== 200 || r.data?.validationResults?.status === 'ERROR') return fail(`Compliance check (${kind}) failed`, r.data);
    pih = s.hash;
  }
  const p = await Z.api.productionCsid(env, cAuth, c.data.requestID);
  if (p.status !== 200 || !p.data?.binarySecurityToken) return fail('Production certificate was refused', p.data);
  const certB64 = Z.tokenToCert(p.data.binarySecurityToken);
  let certExpiresAt = null; try { certExpiresAt = new Date(new crypto.X509Certificate(Buffer.from(certB64, 'base64')).validTo); } catch { /* ignore */ }
  await ZatcaDevice.updateOne({ owner: ownerId }, { $set: {
    env, status: 'active', egsSerial, keyEnc: enc(privateKeyPem), certB64, token: p.data.binarySecurityToken, secretEnc: enc(p.data.secret),
    icv: 0, lastHash: null, certExpiresAt, onboardedAt: new Date(), lastError: null,
  } }, { upsert: true });
  return { ok: true, message: 'Connected to ZATCA. Every new invoice will be signed and reported automatically.' };
}

export async function activeDevice(ownerId) {
  return ZatcaDevice.findOne({ owner: ownerId, status: 'active' }).select('+keyEnc +certB64 +token +secretEnc');
}

// One signing chain per business: each invoice carries the previous one's hash.
const chains = new Map();
const serial = (key, fn) => {
  const prev = chains.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  chains.set(key, run.catch(() => {}));
  return run;
};

/**
 * Sign the next document in the chain and persist it via `persist(signed)`.
 * The chain only advances once persist succeeds, so a failed sale never
 * leaves a gap. Returns whatever persist returns.
 */
export function issueSigned(device, profile, doc, persist) {
  return serial(String(device.owner), async () => {
    const fresh = await ZatcaDevice.findById(device._id).select('icv lastHash').lean();
    const icv = (fresh?.icv || 0) + 1;
    const pih = fresh?.lastHash || Z.FIRST_PIH;
    const seller = sellerFrom(profile);
    const parts = Z.buildInvoice({ ...doc, icv, pih, seller });
    const s = Z.signInvoice(parts, { privateKeyPem: dec(device.keyEnc), certB64: device.certB64, sellerName: seller.name, vatNumber: seller.vatNumber });
    const result = await persist({ ...s, icv, totals: parts.totals });
    const moved = await ZatcaDevice.updateOne({ _id: device._id, icv: icv - 1 }, { $set: { icv, lastHash: s.hash } });
    if (!moved.modifiedCount) logger.error('ZATCA chain moved concurrently', { owner: String(device.owner), icv });
    return result;
  });
}

/** Report one stored document (Sale or CreditNote). Updates its zatca.report fields. */
export async function reportDoc(Model, id) {
  const doc = await Model.findById(id).select('+zatca.xml');
  if (!doc?.zatca?.xml || doc.zatca.report?.status === 'REPORTED') return doc?.zatca?.report?.status;
  const device = await ZatcaDevice.findOne({ owner: doc.owner }).select('+token +secretEnc');
  if (!device?.token) return null;
  const r = await Z.api.report(device.env, { token: device.token, secret: dec(device.secretEnc) }, { xml: doc.zatca.xml, hash: doc.zatca.hash, uuid: doc.invoiceUuid });
  const v = r.data?.validationResults || {};
  const ok = (r.status === 200 || r.status === 202) && r.data?.reportingStatus === 'REPORTED';
  const rejected = r.status === 400 || v.status === 'ERROR';
  const status = ok ? 'REPORTED' : rejected ? 'REJECTED' : 'PENDING';
  await Model.updateOne({ _id: id }, { $set: {
    'zatca.report.status': status, 'zatca.report.at': new Date(),
    'zatca.report.warnings': (v.warningMessages || []).map((m) => `${m.code}: ${m.message}`).slice(0, 10),
    'zatca.report.problems': (v.errorMessages || []).map((m) => `${m.code}: ${m.message}`).slice(0, 10),
    ...(ok || rejected ? {} : { 'zatca.report.lastError': firstMsg(r.data) }),
  }, $inc: { 'zatca.report.attempts': 1 } });
  if (rejected) logger.error('ZATCA rejected a document', { id: String(id), errors: v.errorMessages });
  return status;
}

/** Background sweep: retry anything not yet reported (every few minutes). */
export async function retryPending(models) {
  for (const Model of models) {
    const due = await Model.find({ 'zatca.report.status': 'PENDING', 'zatca.report.attempts': { $lt: 200 } }).select('_id').sort({ createdAt: 1 }).limit(50).lean();
    for (const d of due) { try { await reportDoc(Model, d._id); } catch (e) { logger.warn('ZATCA retry error', { error: e.message }); } }
  }
}
export { dec as _dec, enc as _enc };

// ── fixing rejected documents ────────────────────────────────────────────────
const PAY = { cash: 'cash', transfer: 'transfer', card: 'card', pos: 'card', credit: 'credit' };
export const specForSale = (s) => ({
  kind: 'invoice', number: String(s.invoiceNo), uuid: s.invoiceUuid, issuedAt: s.zatca?.issuedAt || s.createdAt,
  lines: [...(s.serviceItems || []).map((x) => ({ name: x.name, quantity: x.quantity, unitPrice: x.unitPrice })), ...(s.items || []).map((x) => ({ name: x.productName, quantity: x.quantity, unitPrice: x.unitPrice }))],
  discount: s.discount || 0, inclusive: !!s.tax?.inclusive, paymentMethod: PAY[s.paymentMethod] || 'cash',
});
export const specForCreditNote = (cn, sale) => ({
  kind: 'credit', number: `CN-${cn.invoiceNo}`, uuid: cn.invoiceUuid, issuedAt: cn.zatca?.issuedAt || cn.createdAt, refNumber: String(sale?.invoiceNo ?? cn.saleInvoiceNo), reason: cn.reason,
  lines: (cn.lines || []).map((l) => ({ name: l.name, quantity: l.quantity, unitPrice: l.unitPrice })), discount: cn.discount || 0, inclusive: !!cn.tax?.inclusive, paymentMethod: PAY[sale?.paymentMethod] || 'cash',
});

/**
 * Re-sign rejected documents with the business's current (corrected)
 * details as the next links in the chain, keeping number, UUID and date,
 * then report them again. Oldest first.
 */
export async function resubmitRejected(ownerId, profile, { Sale, CreditNote }) {
  const device = await activeDevice(ownerId);
  if (!device) return [];
  const rows = [
    ...(await Sale.find({ owner: ownerId, 'zatca.report.status': 'REJECTED' }).lean()).map((d) => ({ M: Sale, d })),
    ...(await CreditNote.find({ owner: ownerId, 'zatca.report.status': 'REJECTED' }).lean()).map((d) => ({ M: CreditNote, d })),
  ].sort((a, b) => (a.d.zatca?.icv || 0) - (b.d.zatca?.icv || 0)).slice(0, 50);
  const out = [];
  for (const { M, d } of rows) {
    const spec = M === CreditNote ? specForCreditNote(d, await Sale.findById(d.sale).lean()) : specForSale(d);
    await issueSigned(device, profile, spec, (sg) => M.updateOne({ _id: d._id }, { $set: {
      'zatca.qr': sg.qr, 'zatca.icv': sg.icv, 'zatca.hash': sg.hash, 'zatca.xml': sg.xml, 'zatca.report': { status: 'PENDING', attempts: 0 },
    } }));
    out.push({ id: String(d._id), status: await reportDoc(M, d._id) });
  }
  return out;
}
