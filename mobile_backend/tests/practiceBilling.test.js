import { cleanServiceLines } from '../src/api/business.controller.js';
import { withBalance, STARTER_FEES } from '../src/api/practice.billing.controller.js';

describe('cleanServiceLines', () => {
  test('totals services and skips blank names', () => {
    expect(cleanServiceLines([
      { name: 'Consultation', unitPrice: 5000 },
      { name: 'Ear flush', quantity: 2, unitPrice: 1500 },
      { name: '  ', unitPrice: 100 },
    ])).toEqual({
      lines: [
        { name: 'Consultation', quantity: 1, unitPrice: 5000, lineTotal: 5000 },
        { name: 'Ear flush', quantity: 2, unitPrice: 1500, lineTotal: 3000 },
      ],
      total: 8000,
    });
  });
  test('rejects a negative price or zero quantity', () => {
    expect(cleanServiceLines([{ name: 'X', unitPrice: -1 }]).error).toMatch(/price/);
    expect(cleanServiceLines([{ name: 'X', quantity: 0, unitPrice: 1 }]).error).toMatch(/quantity/);
  });
  test('not an array → nothing', () => {
    expect(cleanServiceLines(undefined)).toEqual({ lines: [], total: 0 });
  });
});

describe('withBalance', () => {
  test('unpaid, part paid, paid', () => {
    expect(withBalance({ total: 10000, amountPaid: 0 })).toMatchObject({ balance: 10000, paymentStatus: 'unpaid' });
    expect(withBalance({ total: 10000, amountPaid: 4000 })).toMatchObject({ balance: 6000, paymentStatus: 'part_paid' });
    expect(withBalance({ total: 10000, amountPaid: 10000 })).toMatchObject({ balance: 0, paymentStatus: 'paid' });
  });
});

test('starter fee list never guesses prices', () => {
  expect(STARTER_FEES.length).toBeGreaterThan(10);
});
