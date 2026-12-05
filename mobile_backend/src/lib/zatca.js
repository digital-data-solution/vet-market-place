// ─────────────────────────────────────────────────────────────────────────────
// ZATCA (Saudi Zakat, Tax and Customs Authority) e-invoicing helpers.
//
// Phase 1 ("generation"): every simplified tax invoice (B2C receipt) must be
// produced electronically and carry a QR code holding, as base64 TLV:
//   1 seller name · 2 VAT registration number · 3 invoice timestamp
//   4 invoice total incl. VAT · 5 VAT total
// Invoices are numbered sequentially and never deleted — a credit note
// reverses one instead. Phase 2 ("integration") adds signing + reporting to
// ZATCA's Fatoora platform; see zatcaPhase2 (not here).
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'crypto';
import mongoose from 'mongoose';

/** Saudi VAT number: 15 digits, starting and ending with 3. */
export const isSaudiVat = (v) => /^3\d{13}3$/.test(String(v || '').trim());

/** ZATCA timestamp: ISO 8601 UTC without milliseconds, e.g. 2026-12-05T12:30:00Z */
export const zatcaTimestamp = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z');

const money2 = (n) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);

/** Encode [tag, value] pairs as TLV and return base64. Each value ≤ 255 bytes. */
export function tlvBase64(pairs) {
  const parts = [];
  for (const [tag, value] of pairs) {
    const bytes = Buffer.from(String(value), 'utf8');
    if (bytes.length > 255) throw new Error(`ZATCA TLV field ${tag} too long`);
    parts.push(Buffer.from([tag, bytes.length]), bytes);
  }
  return Buffer.concat(parts).toString('base64');
}

/** Decode a base64 TLV string back to { tag: value } (for tests / checks). */
export function decodeTlv(b64) {
  const buf = Buffer.from(b64, 'base64');
  const out = {};
  for (let i = 0; i < buf.length;) {
    const tag = buf[i]; const len = buf[i + 1];
    out[tag] = buf.subarray(i + 2, i + 2 + len).toString('utf8');
    i += 2 + len;
  }
  return out;
}

/** Phase 1 QR payload for one invoice / credit note. */
export function zatcaQr({ sellerName, vatNumber, timestamp, total, vatAmount }) {
  return tlvBase64([
    [1, sellerName],
    [2, vatNumber],
    [3, zatcaTimestamp(timestamp)],
    [4, money2(total)],
    [5, money2(vatAmount)],
  ]);
}

/** What's missing before a business can issue ZATCA invoices (empty = ready). */
export function zatcaReadiness(profile) {
  const z = profile?.zatca || {}; const t = profile?.tax || {};
  const missing = [];
  if (!(z.sellerNameAr || profile?.headerName)) missing.push('Seller name');
  if (!isSaudiVat(t.number)) missing.push('VAT number (15 digits, starts and ends with 3)');
  if (!t.enabled || Number(t.rate) !== 15) missing.push('VAT 15% switched on');
  return missing;
}

// ── sequential numbering ─────────────────────────────────────────────────────
const counterSchema = new mongoose.Schema({ _id: String, seq: { type: Number, default: 0 } }, { versionKey: false });
const Counter = mongoose.models.Counter || mongoose.model('Counter', counterSchema);

/** Next invoice counter for an owner (atomic; shared by invoices and credit notes). */
export async function nextInvoiceNo(ownerId) {
  const c = await Counter.findOneAndUpdate({ _id: `inv:${ownerId}` }, { $inc: { seq: 1 } }, { new: true, upsert: true });
  return c.seq;
}

export const newInvoiceUuid = () => crypto.randomUUID();
