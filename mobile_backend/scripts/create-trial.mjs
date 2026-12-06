// Create a no-password Business Suite trial and print its link.
//
//   node scripts/create-trial.mjs --name "Trial Clinic" --days 30 --country SA
//   node scripts/create-trial.mjs --extend <code> --days 30      (extend one)
//
// Makes a separate throwaway demo business (never a real user's account) with
// sample stock, plus a trial "staff" that acts as its owner until expiry.
// --country SA sets SAR, Riyadh time, VAT 15% and ZATCA e-invoicing using
// ZATCA's public SAMPLE VAT number (the trial user replaces it with theirs).
import 'dotenv/config';
import crypto from 'crypto';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import StaffMember from '../src/models/StaffMember.js';
import BusinessProfile from '../src/models/BusinessProfile.js';
import Product from '../src/models/Product.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
const days = Number(arg('days', 30));
const SITE = 'https://xpressvetmarketplace.com';

await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
const until = new Date(Date.now() + days * 86400000);

const extend = arg('extend');
if (extend) {
  const s = await StaffMember.findOne({ trialCode: extend });
  if (!s) { console.log('No trial with that code'); process.exit(1); }
  s.trialExpiresAt = until; await s.save();
  await User.updateOne({ _id: s.owner }, { $set: { 'businessAddon.activeUntil': until, 'plan.tier': 'clinic', 'plan.activeUntil': until } });
  console.log(`Extended to ${until.toISOString()}  ${SITE}/trial/${extend}`);
  process.exit(0);
}

const name = arg('name', 'Trial Clinic');
const saudi = arg('country', 'SA') === 'SA';
const tag = crypto.randomBytes(4).toString('hex');
const code = crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 12) + tag.slice(0, 2);

const owner = await User.create({
  name, email: `trial-${tag}@trial.xpressvet.invalid`, password: crypto.randomBytes(24).toString('hex'),
  role: 'vet', businessAddon: { activeUntil: until }, plan: { tier: 'clinic', activeUntil: until },
});
await BusinessProfile.create({
  owner: owner._id, headerName: name,
  ...(saudi ? {
    country: 'Saudi Arabia', city: 'Riyadh', currency: 'SAR', currencySymbol: 'SR', tzOffsetMinutes: 180, locale: 'en',
    tax: { enabled: true, name: 'VAT', rate: 15, number: '310122393500003', inclusive: true },
    zatca: { enabled: true, sellerNameAr: 'عيادة بيطرية تجريبية', crNumber: '1010010000', city: 'Riyadh', district: 'Al Olaya', street: 'King Fahd Rd', buildingNo: '1234', postalCode: '12211' },
    footerNote: 'Sample data — replace the VAT number and names with your own in Settings.',
  } : {}),
});
const P = (n, cat, unit, cost, sell, qty) => ({ owner: owner._id, name: n, category: cat, unit, costPrice: cost, sellPrice: sell, quantity: qty });
await Product.insertMany(saudi ? [
  P('Rabies vaccine (1 dose)', 'Vaccines', 'dose', 25, 80, 40),
  P('DHPPi+L vaccine (dog)', 'Vaccines', 'dose', 35, 120, 30),
  P('Tricat vaccine (cat)', 'Vaccines', 'dose', 30, 110, 30),
  P('Dewormer tablet (cat/dog)', 'Parasite control', 'tablet', 6, 25, 200),
  P('Flea & tick spot-on', 'Parasite control', 'pipette', 28, 75, 50),
  P('Cat dry food 2 kg', 'Food', 'bag', 45, 85, 20),
  P('Amoxicillin-clavulanate 250 mg', 'Medicines', 'tablet', 2, 8, 300),
  P('Meloxicam oral 1.5 mg/ml 10 ml', 'Medicines', 'bottle', 22, 55, 15),
] : [P('Sample product', 'General', 'unit', 100, 150, 20)]);
await StaffMember.create({
  owner: owner._id, name: 'Trial owner', role: 'manager', trialCode: code, trialExpiresAt: until, trialAsOwner: true,
  permissions: { sell: true, viewReports: true, manageInventory: true, adjustStock: true, manageStaff: true, dispense: true, reception: true, clinical: true, lab: true },
});
console.log(`Trial ready until ${until.toISOString()}\n${SITE}/trial/${code}`);
process.exit(0);
