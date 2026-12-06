// Minimal DER (ASN.1) encoder/decoder — just enough for ZATCA CSRs and for
// reading an X.509 certificate's signature. No external dependency.
const len = (n) => {
  if (n < 0x80) return Buffer.from([n]);
  const b = []; while (n > 0) { b.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | b.length, ...b]);
};
export const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
export const seq = (...items) => tlv(0x30, Buffer.concat(items));
export const set = (...items) => tlv(0x31, Buffer.concat(items));
export const int = (n) => tlv(0x02, Buffer.from([n]));
export const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), 'utf8'));
export const printable = (s) => tlv(0x13, Buffer.from(String(s), 'ascii'));
export const octet = (b) => tlv(0x04, b);
export const bitString = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
export const ctx = (n, body, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, body);
export function oid(str) {
  const p = str.split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) {
    const b = [v & 0x7f]; let x = v >>> 7;
    while (x > 0) { b.unshift((x & 0x7f) | 0x80); x >>>= 7; }
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
}
/** Read one TLV at offset → { tag, start (of body), end }. */
export function read(buf, off = 0) {
  const tag = buf[off]; let l = buf[off + 1]; let p = off + 2;
  if (l & 0x80) { const k = l & 0x7f; l = 0; for (let i = 0; i < k; i++) l = (l << 8) | buf[p + i]; p += k; }
  return { tag, start: p, end: p + l };
}
/** Children TLVs of a constructed element. */
export function children(buf, el) {
  const out = []; let p = el.start;
  while (p < el.end) { const c = read(buf, p); out.push(c); p = c.end; }
  return out;
}
