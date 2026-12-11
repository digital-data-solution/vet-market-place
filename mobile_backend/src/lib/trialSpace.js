// Trial clinics are throwaway accounts (email ends @trial.xpressvet.invalid).
// Each trial starts EMPTY so the clinic owns everything in it. These helpers
// wipe a trial back to empty and summarise how a trial is being used.
// They refuse to touch any account that is not a trial account.
import mongoose from 'mongoose';

export const TRIAL_EMAIL = /@trial\.xpressvet\.invalid$/i;

// Everything a clinic creates, by the field that points at the account.
const OWNED = {
  owner: ['Product', 'Sale', 'StockMovement', 'Batch', 'CreditNote', 'DayClose', 'FeeItem', 'PurchaseOrder'],
  vet: ['Client', 'Patient', 'TreatmentRecord', 'VaccinationRecord', 'LabResult', 'Appointment', 'Hospitalization',
    'SurgeryRecord', 'GroomingRecord', 'ClinicalProcedure', 'Estimate', 'ConsentForm', 'BookingRequest', 'OwnerUpdate'],
};

// Country settings only (money, time zone, receipt tax rate) — no names, no
// sample numbers, no e-invoicing switched on.
export const COUNTRY_BLANK = {
  SA: { country: 'Saudi Arabia', currency: 'SAR', currencySymbol: 'SR', tzOffsetMinutes: 180, tax: { enabled: true, name: 'VAT', rate: 15, number: null, inclusive: true } },
  NG: { country: 'Nigeria', currency: 'NGN', currencySymbol: '₦', tzOffsetMinutes: 60, tax: { enabled: false, name: 'VAT', rate: 7.5, number: null, inclusive: false } },
  GH: { country: 'Ghana', currency: 'GHS', currencySymbol: '₵', tzOffsetMinutes: 0, tax: { enabled: false, name: 'VAT', rate: 15, number: null, inclusive: false } },
};

const model = (n) => mongoose.models[n] || null;

/** Delete everything the trial clinic holds and reset its settings to blank. */
export async function clearTrialSpace(ownerId, countryKey = 'NG', { keepStaff = null } = {}) {
  const User = model('User');
  const owner = await User.findById(ownerId).select('email');
  if (!owner || !TRIAL_EMAIL.test(owner.email || '')) throw new Error('Not a trial account — refusing to clear it.');
  const removed = {};
  for (const [field, names] of Object.entries(OWNED)) {
    for (const n of names) {
      const M = model(n); if (!M) continue;
      const r = await M.deleteMany({ [field]: ownerId });
      if (r.deletedCount) removed[n] = r.deletedCount;
    }
  }
  const Staff = model('StaffMember');
  const s = await Staff.deleteMany({ owner: ownerId, trialAsOwner: { $ne: true }, ...(keepStaff ? { $nor: [keepStaff] } : {}) });
  if (s.deletedCount) removed.StaffMember = s.deletedCount;
  const Zd = model('ZatcaDevice');
  if (Zd) { const z = await Zd.deleteMany({ owner: ownerId }); if (z.deletedCount) removed.ZatcaDevice = z.deletedCount; }
  const BP = model('BusinessProfile');
  await BP.deleteOne({ owner: ownerId });
  await BP.create({ owner: ownerId, ...(COUNTRY_BLANK[countryKey] || COUNTRY_BLANK.NG) });
  return removed;
}

/** How a trial is being used: opens, active days and what they have added. */
export async function trialUsage(staff) {
  const id = staff.owner;
  const count = (n, f) => (model(n) ? model(n).countDocuments({ [f]: id }) : 0);
  const [products, sales, clients, patients, visits, staffAdded] = await Promise.all([
    count('Product', 'owner'), count('Sale', 'owner'), count('Client', 'vet'), count('Patient', 'vet'),
    count('TreatmentRecord', 'vet'), model('StaffMember').countDocuments({ owner: id, trialAsOwner: { $ne: true } }),
  ]);
  return {
    opens: staff.trialOpens || 0, firstOpenedAt: staff.trialFirstOpenedAt || null, lastActiveAt: staff.lastActiveAt || null,
    activeDays: (staff.trialActiveDays || []).length, products, sales, clients, patients, visits, staffAdded,
  };
}
