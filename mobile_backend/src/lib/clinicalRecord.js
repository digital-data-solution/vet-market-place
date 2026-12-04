// ─────────────────────────────────────────────────────────────────────────────
// clinicalRecord.js — clean up the structured parts of a visit (vitals, system
// exams, differentials, prescriptions) before they are saved, and do the dose
// arithmetic on the server so a printed prescription always matches its inputs.
//
// The vet always enters the dose (mg/kg). We never suggest a dose — we only
// multiply: dose (mg/kg) × weight (kg) = total mg, and total mg ÷ strength
// (mg per ml / tab / capsule) = amount to give.
// ─────────────────────────────────────────────────────────────────────────────

const num = (v, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  if (v === '' || v === null || v === undefined) return undefined;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  return n;
};
const str = (v, max) => {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s ? s.slice(0, max) : undefined;
};
const round = (n, dp = 2) => Math.round(n * 10 ** dp) / 10 ** dp;
const compact = (obj) => {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
};

export const VITAL_LIMITS = {
  temperatureC: [20, 47],
  heartRate: [1, 600],        // bpm (birds/small mammals can be very fast)
  respiratoryRate: [1, 300],  // breaths/min
  crtSec: [0, 10],
  bodyConditionScore: [1, 9], // 1–9 scale (or 1–5; vet picks which)
  painScore: [0, 10],
  weightKg: [0, 5000],
};

export function sanitizeVitals(input) {
  if (!input || typeof input !== 'object') return undefined;
  const v = compact({
    temperatureC: num(input.temperatureC, ...VITAL_LIMITS.temperatureC),
    heartRate: num(input.heartRate, ...VITAL_LIMITS.heartRate),
    respiratoryRate: num(input.respiratoryRate, ...VITAL_LIMITS.respiratoryRate),
    crtSec: num(input.crtSec, ...VITAL_LIMITS.crtSec),
    bodyConditionScore: num(input.bodyConditionScore, ...VITAL_LIMITS.bodyConditionScore),
    bcsScale: ['5', '9'].includes(String(input.bcsScale)) ? Number(input.bcsScale) : undefined,
    painScore: num(input.painScore, ...VITAL_LIMITS.painScore),
    mucousMembranes: str(input.mucousMembranes, 80),
    hydration: str(input.hydration, 80),
    lymphNodes: str(input.lymphNodes, 200),
    attitude: str(input.attitude, 80),
    pulseQuality: str(input.pulseQuality, 80),
  });
  return Object.keys(v).length ? v : undefined;
}

export const EXAM_FINDINGS = ['normal', 'abnormal', 'not_examined'];

export function sanitizeSystemExams(list) {
  if (!Array.isArray(list)) return undefined;
  const out = [];
  for (const e of list.slice(0, 30)) {
    const system = str(e?.system, 60);
    if (!system) continue;
    const finding = EXAM_FINDINGS.includes(e?.finding) ? e.finding : 'abnormal';
    const notes = str(e?.notes, 1000);
    if (finding === 'not_examined' && !notes) continue;
    out.push(compact({ system, finding, notes }));
  }
  return out;
}

export function sanitizeAttachments(list) {
  if (!Array.isArray(list)) return undefined;
  return list.slice(0, 20).map((a) => {
    const url = str(a?.url, 1000);
    if (!url || !/^https:\/\//i.test(url)) return null;
    return compact({ url, label: str(a?.label, 120), kind: ['image', 'video', 'document'].includes(a?.kind) ? a.kind : 'image' });
  }).filter(Boolean);
}

export function sanitizeDifferentials(list) {
  if (!Array.isArray(list)) return undefined;
  return list.map((d) => str(d, 150)).filter(Boolean).slice(0, 15);
}

// Units for "strength" — how much drug is in one ml / tablet / capsule etc.
export const STRENGTH_UNITS = ['mg/ml', 'mg/tab', 'mg/cap', 'mg/g', 'mg/sachet'];
const AMOUNT_UNIT = { 'mg/ml': 'ml', 'mg/tab': 'tab', 'mg/cap': 'cap', 'mg/g': 'g', 'mg/sachet': 'sachet' };

/**
 * Pure dose arithmetic. Returns { doseMg, amount, amountUnit } — any part that
 * can't be computed from the inputs is left out.
 */
export function computeDose({ doseMgPerKg, weightKg, strength, strengthUnit }) {
  const d = num(doseMgPerKg, 0, 100000);
  const w = num(weightKg, 0, 5000);
  const out = {};
  if (d === undefined || !w) return out;
  out.doseMg = round(d * w, 2);
  const s = num(strength, 0, 1e7);
  if (s && AMOUNT_UNIT[strengthUnit]) {
    out.amount = round(out.doseMg / s, 2);
    out.amountUnit = AMOUNT_UNIT[strengthUnit];
  }
  return out;
}

export function sanitizePrescriptions(list, weightKg) {
  if (!Array.isArray(list)) return undefined;
  const out = [];
  for (const p of list.slice(0, 25)) {
    const drug = str(p?.drug, 120);
    if (!drug) continue;
    const strengthUnit = STRENGTH_UNITS.includes(p?.strengthUnit) ? p.strengthUnit : undefined;
    const base = compact({
      drug,
      formulation: str(p?.formulation, 60),
      strength: num(p?.strength, 0, 1e7),
      strengthUnit,
      doseMgPerKg: num(p?.doseMgPerKg, 0, 100000),
      route: str(p?.route, 40),
      frequency: str(p?.frequency, 60),
      durationDays: num(p?.durationDays, 0, 3650),
      quantity: str(p?.quantity, 60),
      withdrawalMeatDays: num(p?.withdrawalMeatDays, 0, 1000),
      withdrawalMilkDays: num(p?.withdrawalMilkDays, 0, 1000),
      withdrawalEggDays: num(p?.withdrawalEggDays, 0, 1000),
      instructions: str(p?.instructions, 300),
    });
    const calc = computeDose({ ...base, weightKg });
    // A vet may also enter a flat dose (no mg/kg) — keep it if nothing to compute.
    if (calc.doseMg === undefined) {
      const flatMg = num(p?.doseMg, 0, 1e7);
      if (flatMg !== undefined) calc.doseMg = flatMg;
      const flatAmt = num(p?.amount, 0, 1e7);
      if (flatAmt !== undefined) { calc.amount = flatAmt; calc.amountUnit = str(p?.amountUnit, 20); }
    }
    out.push(compact({ ...base, ...calc, weightUsedKg: calc.doseMg !== undefined && base.doseMgPerKg !== undefined ? num(weightKg) : undefined }));
  }
  return out;
}

/** Turn structured prescriptions into one readable line each (for the old
 *  `medications` text field, reminders, and anything that only shows text). */
export function prescriptionsToText(list) {
  if (!Array.isArray(list) || !list.length) return undefined;
  return list.map((p) => {
    const parts = [p.drug];
    if (p.doseMgPerKg !== undefined) parts.push(`${p.doseMgPerKg} mg/kg`);
    if (p.doseMg !== undefined) parts.push(`= ${p.doseMg} mg`);
    if (p.amount !== undefined) parts.push(`(${p.amount} ${p.amountUnit || ''})`.replace(' )', ')'));
    if (p.route) parts.push(p.route);
    if (p.frequency) parts.push(p.frequency);
    if (p.durationDays !== undefined) parts.push(`x ${p.durationDays} day${p.durationDays === 1 ? '' : 's'}`);
    return parts.join(' ');
  }).join('; ').slice(0, 2000);
}

/** Build the clean $set for a treatment record from a request body. */
export function buildTreatmentFields(body, fallbackWeightKg) {
  const pickText = (k, max) => (body[k] !== undefined ? (str(body[k], max) ?? '') : undefined);
  const fields = compact({
    date: body.date || undefined,
    reason: pickText('reason', 300),
    history: pickText('history', 3000),
    diagnosis: pickText('diagnosis', 500),
    diagnosisStatus: ['tentative', 'confirmed'].includes(body.diagnosisStatus) ? body.diagnosisStatus : undefined,
    treatment: pickText('treatment', 2000),
    plan: pickText('plan', 2000),
    ownerInstructions: pickText('ownerInstructions', 2000),
    medications: pickText('medications', 2000),
    weightKg: body.weightKg !== undefined ? num(body.weightKg, ...VITAL_LIMITS.weightKg) : undefined,
    notes: pickText('notes', 3000),
    followUpDate: body.followUpDate !== undefined ? (body.followUpDate || null) : undefined,
    vitals: body.vitals !== undefined ? (sanitizeVitals(body.vitals) || {}) : undefined,
    systemExams: sanitizeSystemExams(body.systemExams),
    differentials: sanitizeDifferentials(body.differentials),
    attachments: sanitizeAttachments(body.attachments),
    visitType: pickText('visitType', 60),
  });
  if (body.prescriptions !== undefined) {
    const w = fields.weightKg ?? num(fallbackWeightKg);
    fields.prescriptions = sanitizePrescriptions(body.prescriptions, w) || [];
    // Keep the plain-text field in step so older app versions still see drugs.
    if (fields.prescriptions.length && !fields.medications) fields.medications = prescriptionsToText(fields.prescriptions);
  }
  return fields;
}
