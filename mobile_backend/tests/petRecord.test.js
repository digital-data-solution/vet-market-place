import { ownerView, newShareToken } from '../src/api/petRecord.controller.js';

const now = new Date('2026-12-10T12:00:00Z');
const base = {
  patient: { name: 'Major', species: 'Dog', breed: 'German Shepherd', sex: 'female', dob: '2026-05-25', weightKg: 8, notes: 'SECRET internal note', microchipId: 'X1' },
  clinic: { name: 'BestLife', phone: '0800' },
  treatments: [{ date: '2026-12-06', reason: 'Hindlimb pain', diagnosis: 'Trauma', diagnosisStatus: 'tentative', differentials: ['HOD'], notes: 'internal',
    ownerInstructions: 'Rest', prescriptions: [{ drug: 'Meloxicam', amount: 0.5, amountUnit: 'ml', frequency: 'SID', durationDays: 5 }, { drug: '' }] }],
  vaccinations: [{ vaccineName: 'Rabies', dateGiven: '2026-01-01', nextDueDate: '2026-12-01' }, { vaccineName: 'DHPP', dateGiven: '2025-01-01', nextDueDate: '2025-06-01' }],
  labResults: [{ testName: 'CBC', results: 'Normal', status: 'pending' }, { testName: 'Empty', status: 'pending' }],
  appointments: [{ start: '2026-12-12T09:00:00Z', reason: 'Recheck' }],
  surgeries: [{ date: '2026-11-01', category: 'Sterilisation', procedure: 'Spay (OVH)', surgeon: 'Dr X' }],
};

test('owner view hides internal fields', () => {
  const v = ownerView({ ...base, now });
  const json = JSON.stringify(v);
  expect(json).not.toMatch(/SECRET|internal|HOD|Dr X|X1/);
  expect(v.visits[0].diagnosis).toBe('Trauma (tentative)');
  expect(v.visits[0].medicines).toHaveLength(1);
});
test('due list: overdue within 30 days shown, older dropped', () => {
  const v = ownerView({ ...base, now });
  expect(v.dueSoon.map((x) => x.name)).toEqual(['Rabies']);
  expect(v.dueSoon[0].overdue).toBe(true);
});
test('lab results with content are shown even if status is pending', () => {
  expect(ownerView({ ...base, now }).labResults.map((l) => l.testName)).toEqual(['CBC']);
});
test('surgery shows category, not surgeon', () => {
  expect(ownerView({ ...base, now }).surgeries[0]).toEqual({ date: new Date('2026-11-01').toISOString(), category: 'Sterilisation', procedure: 'Spay (OVH)', followUpDate: null });
});
test('share token is long and url-safe', () => {
  const t = newShareToken();
  expect(t).toMatch(/^[A-Za-z0-9_-]{24}$/);
});
