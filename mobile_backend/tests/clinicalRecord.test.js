import {
  computeDose,
  sanitizeVitals,
  sanitizeSystemExams,
  sanitizePrescriptions,
  prescriptionsToText,
  buildTreatmentFields,
} from '../src/lib/clinicalRecord.js';

describe('computeDose', () => {
  test('mg/kg × weight, then ÷ tablet strength', () => {
    // 12.5 mg/kg amoxicillin-clavulanate, 24 kg dog, 250 mg tablets
    expect(computeDose({ doseMgPerKg: 12.5, weightKg: 24, strength: 250, strengthUnit: 'mg/tab' }))
      .toEqual({ doseMg: 300, amount: 1.2, amountUnit: 'tab' });
  });

  test('injectable: ÷ mg/ml gives ml', () => {
    // 0.2 mg/kg, 24 kg, 10 mg/ml → 4.8 mg → 0.48 ml
    expect(computeDose({ doseMgPerKg: 0.2, weightKg: 24, strength: 10, strengthUnit: 'mg/ml' }))
      .toEqual({ doseMg: 4.8, amount: 0.48, amountUnit: 'ml' });
  });

  test('accepts numbers typed as text, including a comma decimal', () => {
    expect(computeDose({ doseMgPerKg: '0,1', weightKg: '24', strength: '5', strengthUnit: 'mg/ml' }))
      .toEqual({ doseMg: 2.4, amount: 0.48, amountUnit: 'ml' });
  });

  test('no weight or no dose → nothing calculated', () => {
    expect(computeDose({ doseMgPerKg: 10 })).toEqual({});
    expect(computeDose({ weightKg: 10 })).toEqual({});
  });

  test('unknown strength unit → total mg only', () => {
    expect(computeDose({ doseMgPerKg: 10, weightKg: 5, strength: 50, strengthUnit: 'IU/ml' })).toEqual({ doseMg: 50 });
  });
});

describe('sanitizeVitals', () => {
  test('keeps valid values, drops impossible ones', () => {
    expect(sanitizeVitals({ temperatureC: '39.4', heartRate: 120, respiratoryRate: 'abc', crtSec: 99, mucousMembranes: ' Pink, moist ' }))
      .toEqual({ temperatureC: 39.4, heartRate: 120, mucousMembranes: 'Pink, moist' });
  });
  test('empty → undefined', () => {
    expect(sanitizeVitals({})).toBeUndefined();
    expect(sanitizeVitals(null)).toBeUndefined();
  });
});

describe('sanitizeSystemExams', () => {
  test('drops blank systems and unexamined entries with no notes', () => {
    expect(sanitizeSystemExams([
      { system: 'Ears', finding: 'abnormal', notes: 'Brown waxy discharge, left ear, painful' },
      { system: 'Eyes', finding: 'normal' },
      { system: 'Neuro', finding: 'not_examined' },
      { system: '', finding: 'normal' },
      { system: 'Skin', finding: 'weird' },
    ])).toEqual([
      { system: 'Ears', finding: 'abnormal', notes: 'Brown waxy discharge, left ear, painful' },
      { system: 'Eyes', finding: 'normal' },
      { system: 'Skin', finding: 'abnormal' },
    ]);
  });
});

describe('prescriptions', () => {
  const rx = sanitizePrescriptions([
    { drug: 'Meloxicam', doseMgPerKg: 0.1, strength: 1.5, strengthUnit: 'mg/ml', route: 'Oral (PO)', frequency: 'Once daily (SID)', durationDays: 5 },
    { drug: 'Ear cleaner', instructions: 'Clean both ears daily' },
    { drug: '' },
  ], 24);

  test('calculates each line from the visit weight and drops blank drugs', () => {
    expect(rx).toHaveLength(2);
    expect(rx[0]).toMatchObject({ doseMg: 2.4, amount: 1.6, amountUnit: 'ml', weightUsedKg: 24 });
    expect(rx[1]).toEqual({ drug: 'Ear cleaner', instructions: 'Clean both ears daily' });
  });

  test('readable text summary', () => {
    expect(prescriptionsToText(rx)).toBe('Meloxicam 0.1 mg/kg = 2.4 mg (1.6 ml) Oral (PO) Once daily (SID) x 5 days; Ear cleaner');
  });
});

describe('buildTreatmentFields', () => {
  test('uses the patient weight when the visit has none, and fills medications text', () => {
    const f = buildTreatmentFields({
      reason: 'Shaking head',
      differentials: ['Otitis externa', ' ', 'Ear mites'],
      prescriptions: [{ drug: 'Ivermectin', doseMgPerKg: 0.2, strength: 10, strengthUnit: 'mg/ml', route: 'Subcutaneous (SC)' }],
    }, 24);
    expect(f.differentials).toEqual(['Otitis externa', 'Ear mites']);
    expect(f.prescriptions[0]).toMatchObject({ doseMg: 4.8, amount: 0.48, amountUnit: 'ml' });
    expect(f.medications).toContain('Ivermectin 0.2 mg/kg = 4.8 mg (0.48 ml)');
    expect(f).not.toHaveProperty('vitals');
  });

  test('only fields that were sent are set (partial update safe)', () => {
    expect(buildTreatmentFields({ notes: 'ok' })).toEqual({ notes: 'ok' });
  });
});

describe('attachments and withdrawal', () => {
  test('only https links are kept', () => {
    const f = buildTreatmentFields({ attachments: [{ url: 'https://res.cloudinary.com/x/ear.jpg', label: 'Left ear' }, { url: 'javascript:alert(1)' }] });
    expect(f.attachments).toEqual([{ url: 'https://res.cloudinary.com/x/ear.jpg', label: 'Left ear', kind: 'image' }]);
  });
  test('withdrawal days are kept on the prescription', () => {
    const [p] = sanitizePrescriptions([{ drug: 'Oxytetracycline LA', withdrawalMeatDays: '28', withdrawalMilkDays: 7 }], 300);
    expect(p).toMatchObject({ withdrawalMeatDays: 28, withdrawalMilkDays: 7 });
  });
});
