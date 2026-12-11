// Ward treatment sheet: the doctor's orders become due times; nursing staff
// (or the doctor) record each dose as given / skipped with their name.
// Pure functions here so the server (overdue badge) and tests agree.
//
// An order: { everyHours: 1..48 | null, startAt, endAt?, stoppedAt?, prn? }
//   prn (as needed) and once-only orders have no repeating schedule.
export const GRACE_MIN = 30; // a dose is "due" from its time until 30 min after; later = overdue

/** Due times of one order between from and to (Dates). */
export function dueTimes(order, from, to) {
  if (!order || order.prn) return [];
  const start = new Date(order.startAt).getTime();
  const stop = Math.min(
    order.endAt ? new Date(order.endAt).getTime() : Infinity,
    order.stoppedAt ? new Date(order.stoppedAt).getTime() : Infinity,
  );
  const a = from.getTime(); const b = Math.min(to.getTime(), stop);
  if (!order.everyHours) return start >= a && start < b ? [new Date(start)] : []; // once only
  const step = order.everyHours * 3600000;
  const out = [];
  let k = Math.max(0, Math.ceil((a - start) / step));
  for (let t = start + k * step; t < b && out.length < 200; k += 1, t = start + k * step) out.push(new Date(t));
  return out;
}

/** Status of one due time given the recorded doses. */
export function slotStatus(order, dueAt, doses, now = new Date()) {
  const key = new Date(dueAt).getTime();
  const d = (doses || []).find((x) => String(x.order) === String(order._id) && x.dueAt && new Date(x.dueAt).getTime() === key);
  if (d) return { state: d.status, dose: d };
  const late = now.getTime() - key;
  if (late > GRACE_MIN * 60000) return { state: 'overdue' };
  if (late >= -GRACE_MIN * 60000) return { state: 'due' };
  return { state: 'upcoming' };
}

/** Overdue + due-now counts for one stay (looks back 24 h). */
export function stayCounts(stay, now = new Date()) {
  let overdue = 0; let due = 0;
  const from = new Date(now.getTime() - 24 * 3600000); const to = new Date(now.getTime() + GRACE_MIN * 60000);
  for (const o of stay.orders || []) {
    for (const t of dueTimes(o, from, to)) {
      const s = slotStatus(o, t, stay.doses, now).state;
      if (s === 'overdue') overdue += 1; else if (s === 'due') due += 1;
    }
  }
  return { overdue, due };
}
