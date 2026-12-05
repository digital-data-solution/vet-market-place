import { buildStatement } from '../src/api/practice.billing.controller.js';

const START = new Date('2026-12-01T00:00:00Z');
const END = new Date('2027-01-01T00:00:00Z');

test('brought forward, bills, part payments, carried forward', () => {
  const sales = [
    // November bill, part paid in November, balance paid in December
    { _id: 'aaaaaa111111', createdAt: '2026-11-10T10:00:00Z', total: 10000, serviceItems: [{ name: 'Vaccination' }],
      payments: [{ at: '2026-11-10T10:00:00Z', amount: 6000, method: 'cash' }, { at: '2026-12-02T09:00:00Z', amount: 4000, method: 'transfer' }] },
    // December bill: 20k, 15k paid
    { _id: 'bbbbbbce3bc2', createdAt: '2026-12-05T09:53:00Z', total: 20000, discount: 5000, patient: { name: 'Major' },
      serviceItems: [{ name: 'Consultation' }, { name: 'House visit' }], payments: [{ at: '2026-12-05T09:53:00Z', amount: 15000, method: 'transfer' }] },
    // January bill is outside the period
    { _id: 'cccccc000000', createdAt: '2027-01-03T09:00:00Z', total: 999, payments: [] },
  ];
  const s = buildStatement(sales, START, END);
  expect(s.openingBalance).toBe(4000);
  expect(s.charges).toBe(20000);
  expect(s.paid).toBe(19000);
  expect(s.closingBalance).toBe(5000);
  expect(s.lines.map((l) => [l.type, l.balance])).toEqual([['payment', 0], ['bill', 20000], ['payment', 5000]]);
  expect(s.lines[1]).toMatchObject({ ref: 'CE3BC2', patient: 'Major', description: 'Consultation, House visit' });
});

test('legacy bill without payments list counts amountPaid on the bill date', () => {
  const s = buildStatement([{ _id: 'dddddd000001', createdAt: '2026-12-10T00:00:00Z', total: 5000, amountPaid: 5000, paymentMethod: 'cash', items: [{ productName: 'Ivermectin' }] }], START, END);
  expect(s.closingBalance).toBe(0);
  expect(s.lines).toHaveLength(2);
});

test('payment stamped a moment before its own bill still lists after it', () => {
  const s = buildStatement([{ _id: 'eeeeee000001', createdAt: '2026-12-05T09:53:38.500Z', total: 20000,
    payments: [{ at: '2026-12-05T09:53:38.100Z', amount: 15000, method: 'transfer' }] }], START, END);
  expect(s.lines.map((l) => [l.type, l.balance])).toEqual([['bill', 20000], ['payment', 5000]]);
});
