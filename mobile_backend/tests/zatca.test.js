import { zatcaQr, decodeTlv, isSaudiVat, zatcaTimestamp, tlvBase64, zatcaReadiness } from '../src/lib/zatca.js';
import { buildStatement } from '../src/api/practice.billing.controller.js';

test('VAT number format', () => {
  expect(isSaudiVat('310122393500003')).toBe(true);
  expect(isSaudiVat('310122393500004')).toBe(false);
  expect(isSaudiVat('31012239350000')).toBe(false);
});

test('QR is base64 TLV with the five phase-1 fields', () => {
  const qr = zatcaQr({ sellerName: 'عيادة الرفق بالحيوان', vatNumber: '310122393500003', timestamp: '2026-12-05T12:30:45.123Z', total: 115, vatAmount: 15 });
  expect(decodeTlv(qr)).toEqual({ 1: 'عيادة الرفق بالحيوان', 2: '310122393500003', 3: '2026-12-05T12:30:45Z', 4: '115.00', 5: '15.00' });
});

test('matches the widely published ZATCA sample encoding', () => {
  // Sample from ZATCA's QR guideline (Bobs Records / 310122393500003).
  const b64 = tlvBase64([[1, 'Bobs Records'], [2, '310122393500003'], [3, '2022-04-25T15:30:00Z'], [4, '1000.00'], [5, '150.00']]);
  expect(b64).toBe('AQxCb2JzIFJlY29yZHMCDzMxMDEyMjM5MzUwMDAwMwMUMjAyMi0wNC0yNVQxNTozMDowMFoEBzEwMDAuMDAFBjE1MC4wMA==');
});

test('timestamp drops milliseconds', () => {
  expect(zatcaTimestamp('2026-12-05T09:53:38.512Z')).toBe('2026-12-05T09:53:38Z');
});

test('readiness lists what is missing', () => {
  expect(zatcaReadiness({ headerName: 'X', tax: { enabled: true, rate: 15, number: '310122393500003' } })).toEqual([]);
  expect(zatcaReadiness({ tax: { enabled: false, rate: 0, number: '12' } })).toHaveLength(3);
});

test('statement: a credit note cancels the bill, a refund re-adds what was handed back', () => {
  const START = new Date('2026-12-01T00:00:00Z'); const END = new Date('2027-01-01T00:00:00Z');
  const s = buildStatement([{ _id: 'ffffff000001', createdAt: '2026-12-05T10:00:00Z', total: 115,
    payments: [{ at: '2026-12-05T10:00:00Z', amount: 115 }],
    credit: { createdAt: '2026-12-06T10:00:00Z', total: 115, refunded: 115, reason: 'wrong patient' } }], START, END);
  expect(s.closingBalance).toBe(0);
  expect(s.lines.map((l) => l.type)).toEqual(['bill', 'payment', 'credit']);
});
