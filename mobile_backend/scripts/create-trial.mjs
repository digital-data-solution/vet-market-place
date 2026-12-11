// No-password Business Suite trials (xpressvetmarketplace.com/trial/<code>).
//
//   node scripts/create-trial.mjs --country NG --for "Dr Esther Ojo, Lagos" [--name "Clinic name"] [--days 30]
//   node scripts/create-trial.mjs --extend <code> --days 30     extend one
//   node scripts/create-trial.mjs --reset <code> --country SA   wipe one back to empty
//   node scripts/create-trial.mjs --login <code> --username dr.x --out file   add a username+password
//   node scripts/create-trial.mjs --report                      who opened / used their trial
//
// Every trial is a separate throwaway account (never a real user's) and starts
// EMPTY: no sample products, sales, clients, names or tax numbers. The clinic
// owns everything in it. Only country settings are set (currency, time zone,
// receipt tax rate). --name is used only if the clinic gave us its name.
// --for is an internal label so the report shows who each trial belongs to.
import 'dotenv/config';
import crypto from 'crypto';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import StaffMember from '../src/models/StaffMember.js';
import BusinessProfile from '../src/models/BusinessProfile.js';
import '../src/models/Product.js'; import '../src/models/Sale.js'; import '../src/models/StockMovement.js';
import '../src/models/Batch.js'; import '../src/models/CreditNote.js'; import '../src/models/DayClose.js'; import '../src/models/FeeItem.js';
import '../src/models/Client.js'; import '../src/models/Patient.js'; import '../src/models/TreatmentRecord.js';
import '../src/models/VaccinationRecord.js'; import '../src/models/LabResult.js'; import '../src/models/Appointment.js';
import '../src/models/Hospitalization.js'; import '../src/models/SurgeryRecord.js'; import '../src/models/GroomingRecord.js';
import '../src/models/ClinicalProcedure.js'; import '../src/models/Estimate.js'; import '../src/models/ConsentForm.js'; import '../src/models/BookingRequest.js'; import '../src/models/PurchaseOrder.js'; import '../src/models/OwnerUpdate.js'; import '../src/lib/zatca/device.js';
import { clearTrialSpace, trialUsage, COUNTRY_BLANK } from '../src/lib/trialSpace.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const days = Number(arg('days', 30));
const country = String(arg('country', 'NG')).toUpperCase();
const SITE = 'https://xpressvetmarketplace.com';
const d = (x) => (x ? new Date(x).toISOString().slice(0, 16).replace('T', ' ') : '—');

await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
const until = new Date(Date.now() + days * 86400000);

if (flag('report')) {
  const trials = await StaffMember.find({ trialAsOwner: true }).select('+trialCode owner trialLabel trialExpiresAt trialOpens trialFirstOpenedAt trialActiveDays lastActiveAt createdAt').sort({ createdAt: 1 });
  for (const t of trials) {
    const u = await trialUsage(t);
    const p = await BusinessProfile.findOne({ owner: t.owner }).select('headerName country').lean();
    console.log(`\n${t.trialLabel || p?.headerName || '(no label)'} · ${p?.country || ''} · ${SITE}/trial/${t.trialCode}`);
    console.log(`  made ${d(t.createdAt)} · ends ${d(t.trialExpiresAt)}${t.trialExpiresAt < new Date() ? ' (ENDED)' : ''}`);
    console.log(`  opened ${u.opens}× · first ${d(u.firstOpenedAt)} · last active ${d(u.lastActiveAt)} · active on ${u.activeDays} day(s)`);
    console.log(`  added: ${u.products} products, ${u.sales} sales, ${u.clients} clients, ${u.patients} patients, ${u.visits} visits, ${u.staffAdded} staff`);
  }
  process.exit(0);
}

const login = arg('login');
if (login) {
  // Give a trial owner a username + password too (same space as the link).
  const s = await StaffMember.findOne({ trialCode: login, trialAsOwner: true });
  if (!s) { console.log('No trial with that code'); process.exit(1); }
  const username = String(arg('username', '')).toLowerCase().trim();
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) { console.log('Give --username (3-40 letters/numbers)'); process.exit(1); }
  const taken = await StaffMember.findOne({ username, _id: { $ne: s._id } });
  if (taken) { console.log('That username is taken'); process.exit(1); }
  const password = arg('password') || (crypto.randomBytes(6).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 6) + '-' + crypto.randomInt(1000, 9999));
  s.username = username; s.passwordHash = await StaffMember.hashPassword(password); await s.save();
  const out = arg('out');
  const text = `Sign in: ${SITE}/staff-login
Username: ${username}
Password: ${password}
`;
  if (out) { (await import('fs')).writeFileSync(out, text); console.log(`Login set for ${username}; details written to ${out}`); }
  else console.log(text);
  process.exit(0);
}

const extend = arg('extend');
if (extend) {
  const s = await StaffMember.findOne({ trialCode: extend });
  if (!s) { console.log('No trial with that code'); process.exit(1); }
  s.trialExpiresAt = until; await s.save();
  await User.updateOne({ _id: s.owner }, { $set: { 'businessAddon.activeUntil': until, 'plan.tier': 'clinic', 'plan.activeUntil': until } });
  console.log(`Extended to ${until.toISOString()}  ${SITE}/trial/${extend}`);
  process.exit(0);
}

const reset = arg('reset');
if (reset) {
  const s = await StaffMember.findOne({ trialCode: reset, trialAsOwner: true });
  if (!s) { console.log('No trial with that code'); process.exit(1); }
  const removed = await clearTrialSpace(s.owner, country);
  // Usage counters restart too, so the report shows only the clinic's own use.
  await StaffMember.updateOne({ _id: s._id }, { $set: { trialOpens: 0, trialFirstOpenedAt: null, trialActiveDays: [], lastActiveAt: null, ...(arg('for') ? { trialLabel: arg('for') } : {}) } });
  console.log('Removed:', JSON.stringify(removed), `\nEmpty again: ${SITE}/trial/${reset}`);
  process.exit(0);
}

if (!COUNTRY_BLANK[country]) { console.log(`Unknown --country ${country}. Use one of: ${Object.keys(COUNTRY_BLANK).join(', ')}`); process.exit(1); }
const name = arg('name', null);
const tag = crypto.randomBytes(4).toString('hex');
const code = crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 12) + tag.slice(0, 2);
const owner = await User.create({
  name: name || 'My clinic', email: `trial-${tag}@trial.xpressvet.invalid`, password: crypto.randomBytes(24).toString('hex'),
  role: 'vet', businessAddon: { activeUntil: until }, plan: { tier: 'clinic', activeUntil: until },
});
await BusinessProfile.create({ owner: owner._id, ...(name ? { headerName: name } : {}), ...COUNTRY_BLANK[country] });
await StaffMember.create({
  owner: owner._id, name: 'Trial owner', role: 'manager', trialCode: code, trialExpiresAt: until, trialAsOwner: true, trialLabel: arg('for', null),
  permissions: { sell: true, viewReports: true, manageInventory: true, adjustStock: true, manageStaff: true, dispense: true, reception: true, clinical: true, lab: true },
});
console.log(`Empty trial ready until ${until.toISOString()}\n${SITE}/trial/${code}`);
process.exit(0);
