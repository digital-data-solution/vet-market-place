// Shared DEMO clinics (xpressvetmarketplace.com/demo and /demo/sa).
//
//   node scripts/create-demo.mjs --country NG      create (or refill) the Nigeria demo
//   node scripts/create-demo.mjs --country SA      create (or refill) the Saudi demo
//   node scripts/create-demo.mjs --report          who opened which demo role
//
// Made-up sample data only. The server also refills each demo on the first
// open of every local day (src/lib/demoClinic.js).
import 'dotenv/config';
import mongoose from 'mongoose';
import '../src/models/User.js'; import '../src/models/StaffMember.js'; import '../src/models/BusinessProfile.js';
import '../src/models/Product.js'; import '../src/models/Sale.js'; import '../src/models/StockMovement.js';
import '../src/models/Batch.js'; import '../src/models/CreditNote.js'; import '../src/models/DayClose.js'; import '../src/models/FeeItem.js';
import '../src/models/Client.js'; import '../src/models/Patient.js'; import '../src/models/TreatmentRecord.js';
import '../src/models/VaccinationRecord.js'; import '../src/models/LabResult.js'; import '../src/models/Appointment.js';
import '../src/models/Hospitalization.js'; import '../src/models/SurgeryRecord.js'; import '../src/models/GroomingRecord.js';
import '../src/models/ClinicalProcedure.js'; import '../src/models/Estimate.js'; import '../src/models/ConsentForm.js';
import '../src/models/BookingRequest.js'; import '../src/models/PurchaseOrder.js'; import '../src/models/OwnerUpdate.js'; import '../src/lib/zatca/device.js';
import { createDemoClinic, DEMO_COUNTRIES } from '../src/lib/demoClinic.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);

if (process.argv.includes('--report')) {
  const rows = await mongoose.model('StaffMember').find({ demoRole: { $ne: null } }).select('demoCountry demoRole trialOpens lastActiveAt demoResetAt').sort({ demoCountry: 1 }).lean();
  for (const r of rows) console.log(`${r.demoCountry} ${r.demoRole.padEnd(9)} opened ${r.trialOpens || 0}x  last ${r.lastActiveAt ? r.lastActiveAt.toISOString().slice(0, 16) : '-'}  refilled ${r.demoResetAt ? r.demoResetAt.toISOString().slice(0, 16) : '-'}`);
  process.exit(0);
}
const cc = String(arg('country', 'NG')).toUpperCase();
if (!DEMO_COUNTRIES.includes(cc)) { console.log(`Use --country ${DEMO_COUNTRIES.join(' or ')}`); process.exit(1); }
const owner = await createDemoClinic(cc);
console.log(`Demo ${cc} ready (owner ${owner._id}). https://xpressvetmarketplace.com/demo${cc === 'NG' ? '' : '/' + cc.toLowerCase()}`);
process.exit(0);
