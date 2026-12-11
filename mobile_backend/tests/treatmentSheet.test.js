import { dueTimes, slotStatus, stayCounts } from '../src/lib/treatmentSheet.js';

const H = 3600000;
const t0 = new Date('2026-12-11T08:00:00Z');

test('every 8 h gives 3 doses a day', () => {
  const o = { _id: 'a', everyHours: 8, startAt: t0 };
  const d = dueTimes(o, t0, new Date(t0.getTime() + 24 * H));
  expect(d.map((x) => x.toISOString())).toEqual(['2026-12-11T08:00:00.000Z', '2026-12-11T16:00:00.000Z', '2026-12-12T00:00:00.000Z']);
});
test('stopped order has no more doses', () => {
  const o = { _id: 'a', everyHours: 6, startAt: t0, stoppedAt: new Date(t0.getTime() + 7 * H) };
  expect(dueTimes(o, t0, new Date(t0.getTime() + 24 * H)).length).toBe(2);
});
test('as-needed has no schedule; once-only has one time', () => {
  expect(dueTimes({ prn: true, startAt: t0 }, t0, new Date(t0.getTime() + 24 * H))).toEqual([]);
  expect(dueTimes({ everyHours: null, startAt: t0 }, t0, new Date(t0.getTime() + 24 * H)).length).toBe(1);
});
test('window in the middle of a schedule', () => {
  const o = { everyHours: 4, startAt: t0 };
  const d = dueTimes(o, new Date(t0.getTime() + 5 * H), new Date(t0.getTime() + 13 * H));
  expect(d.map((x) => (x - t0) / H)).toEqual([8, 12]);
});
test('due, overdue, given', () => {
  const o = { _id: 'o1', everyHours: 12, startAt: t0 };
  expect(slotStatus(o, t0, [], new Date(t0.getTime() + 10 * 60000)).state).toBe('due');
  expect(slotStatus(o, t0, [], new Date(t0.getTime() + 2 * H)).state).toBe('overdue');
  expect(slotStatus(o, t0, [], new Date(t0.getTime() - 2 * H)).state).toBe('upcoming');
  expect(slotStatus(o, t0, [{ order: 'o1', dueAt: t0, status: 'given' }], new Date(t0.getTime() + 2 * H)).state).toBe('given');
});
test('stay counts', () => {
  const now = new Date(t0.getTime() + 9 * H);
  const stay = { orders: [{ _id: 'o1', everyHours: 4, startAt: t0 }], doses: [{ order: 'o1', dueAt: t0, status: 'given' }] };
  // due at 0 (given), 4 (overdue), 8 (overdue: 1 h late)
  expect(stayCounts(stay, now)).toEqual({ overdue: 2, due: 0 });
});
