import { cleanAppointment, courseEndDate } from '../src/api/practice.schedule.controller.js';

describe('cleanAppointment', () => {
  test('keeps valid fields and drops bad ones', () => {
    const out = cleanAppointment({ start: '2026-12-06T09:00:00Z', durationMin: '45', type: 'house_call', status: 'nope',
      name: ' Mummy Daramola ', phone: '0803 000 0000', callOutFee: '3000', distanceKm: -2, walkIn: 1 });
    expect(out).toEqual({ start: new Date('2026-12-06T09:00:00Z'), durationMin: 45, type: 'house_call',
      name: 'Mummy Daramola', phone: '0803 000 0000', callOutFee: 3000, walkIn: true });
  });
  test('invalid date is dropped', () => {
    expect(cleanAppointment({ start: 'tomorrow-ish' })).toEqual({});
  });
});

describe('courseEndDate', () => {
  test('longest course from the visit date', () => {
    expect(courseEndDate({ date: '2026-12-04T00:00:00Z', prescriptions: [{ durationDays: 5 }, { durationDays: 14 }] }))
      .toEqual(new Date('2026-12-18T00:00:00Z'));
  });
  test('no durations → null', () => {
    expect(courseEndDate({ date: '2026-12-04', prescriptions: [{ drug: 'x' }] })).toBeNull();
  });
});
