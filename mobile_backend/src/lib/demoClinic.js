// Shared DEMO clinics for prospects (xpressvetmarketplace.com/demo).
//
// One throwaway clinic per country (email demo-<cc>@trial.xpressvet.invalid),
// filled with MADE-UP sample data: no real clinic, client or phone number.
// Anyone can open it as one of five roles (owner, reception, vet, lab, cashier)
// so a clinic can see exactly what each member of its team would see.
// The clinic is wiped and re-filled on the first open of each local day, so
// whatever visitors type disappears by the next day.
import crypto from 'crypto';
import mongoose from 'mongoose';
import { clearTrialSpace, COUNTRY_BLANK, TRIAL_EMAIL } from './trialSpace.js';
import { nextInvoiceNo, newInvoiceUuid } from './zatca.js';
import { dueTimes } from './treatmentSheet.js';

export const DEMO_COUNTRIES = ['NG', 'SA', 'GH'];
export const demoEmail = (cc) => `demo-${String(cc).toLowerCase()}@trial.xpressvet.invalid`;

const ALL = { sell: true, viewReports: true, manageInventory: true, adjustStock: true, manageStaff: true, dispense: true, reception: true, clinical: true, lab: true, nursing: true };
const NONE = { sell: false, viewReports: false, manageInventory: false, adjustStock: false, manageStaff: false, dispense: false, reception: false, clinical: false, lab: false, nursing: false };

// Each demo role and the exact permissions a real clinic would give that person.
export const DEMO_ROLES = {
  owner:     { perms: ALL, names: { NG: 'Dr Ada (Owner)', SA: 'Dr Mona (Owner)', GH: 'Dr Akosua (Owner)' } },
  reception: { perms: { ...NONE, reception: true }, names: { NG: 'Grace (Reception)', SA: 'Huda (Reception)', GH: 'Efua (Reception)' } },
  nurse:     { perms: { ...NONE, nursing: true }, names: { NG: 'Ruth (Nurse / Vet tech)', SA: 'Layla (Nurse / Vet tech)', GH: 'Abena (Nurse / Vet tech)' } },
  vet:       { perms: { ...NONE, clinical: true, dispense: true }, names: { NG: 'Dr Tobi (Vet)', SA: 'Dr Sami (Vet)', GH: 'Dr Kwame (Vet)' } },
  lab:       { perms: { ...NONE, lab: true }, names: { NG: 'Emeka (Lab)', SA: 'Yusuf (Lab)', GH: 'Kojo (Lab)' } },
  cashier:   { perms: { ...NONE, sell: true }, names: { NG: 'Halima (Cashier)', SA: 'Ali (Cashier)', GH: 'Ama (Cashier)' } },
};

const model = (n) => mongoose.models[n];
const DAY = 86400000;
const FAR = () => new Date(Date.now() + 3650 * DAY);

/** Start of today in the clinic's own time zone, as a UTC Date. */
export function localDayStart(tzOffsetMinutes = 60, now = Date.now()) {
  const off = tzOffsetMinutes * 60000;
  return new Date(Math.floor((now + off) / DAY) * DAY - off);
}

/** Create the demo clinic for a country (owner account, profile, 5 role logins). Safe to re-run. */
export async function createDemoClinic(cc) {
  if (!DEMO_COUNTRIES.includes(cc)) throw new Error(`No demo for ${cc}`);
  const User = model('User'); const Staff = model('StaffMember');
  let owner = await User.findOne({ email: demoEmail(cc) });
  if (!owner) {
    owner = await User.create({
      name: cc === 'SA' ? 'Demo Veterinary Clinic' : 'Demo Veterinary Clinic', email: demoEmail(cc),
      password: crypto.randomBytes(24).toString('hex'), role: 'vet',
      businessAddon: { activeUntil: FAR() }, plan: { tier: 'clinic', activeUntil: FAR() },
    });
  }
  for (const [role, r] of Object.entries(DEMO_ROLES)) {
    const exists = await Staff.findOne({ owner: owner._id, demoRole: role });
    if (exists) continue;
    await Staff.create({
      owner: owner._id, name: r.names[cc], role: role === 'owner' ? 'manager' : 'rep', permissions: r.perms,
      demoRole: role, demoCountry: cc, trialLabel: `DEMO ${cc} ${role}`,
      ...(role === 'owner' ? { trialAsOwner: true, trialExpiresAt: FAR() } : {}),
    });
  }
  await resetDemoClinic(owner._id, cc);
  return owner;
}

/** Wipe the demo clinic and fill it with fresh sample data. Refuses anything not a demo account. */
export async function resetDemoClinic(ownerId, cc) {
  const owner = await model('User').findById(ownerId).select('email');
  if (!owner || !TRIAL_EMAIL.test(owner.email || '') || owner.email !== demoEmail(cc)) throw new Error('Not a demo account — refusing to reset it.');
  // Keep the 5 role logins (so open sessions keep working); wipe everything else.
  await clearTrialSpace(ownerId, cc, { keepStaff: { demoRole: { $ne: null } } });
  await mongoose.connection.collection('counters').deleteOne({ _id: `inv:${ownerId}` });
  await seedDemo(ownerId, cc);
  await model('StaffMember').updateMany({ owner: ownerId, demoRole: { $ne: null } }, { $set: { demoResetAt: new Date() } });
  await model('StaffMember').updateOne({ owner: ownerId, demoRole: 'owner' }, { $set: { trialExpiresAt: FAR() } });
  await model('User').updateOne({ _id: ownerId }, { $set: { 'businessAddon.activeUntil': FAR(), 'plan.tier': 'clinic', 'plan.activeUntil': FAR() } });
}

/** Reset once per local day: the first opener of the day claims the reset atomically. */
export async function resetDemoIfStale(ownerStaff, cc) {
  const tz = (COUNTRY_BLANK[cc] || COUNTRY_BLANK.NG).tzOffsetMinutes;
  const dayStart = localDayStart(tz);
  if (ownerStaff.demoResetAt && ownerStaff.demoResetAt >= dayStart) return false;
  const claimed = await model('StaffMember').findOneAndUpdate(
    { _id: ownerStaff._id, $or: [{ demoResetAt: null }, { demoResetAt: { $lt: dayStart } }] },
    { $set: { demoResetAt: new Date() } },
  );
  if (!claimed) return false; // someone else is resetting it right now
  await resetDemoClinic(ownerStaff.owner, cc);
  return true;
}

// ── sample data ─────────────────────────────────────────────────────────────
// Names are made up. Clients have NO phone numbers, so no WhatsApp button in
// the demo can ever message a real person.
const SAMPLE = {
  NG: {
    profile: { headerName: 'Demo Veterinary Clinic', addressLine: '1 Sample Street', city: 'Ikeja, Lagos', footerNote: 'Demo clinic — sample data only', paymentDetails: 'Demo only: no real account', locale: 'en' },
    clients: ['Mrs Adaeze Okafor', 'Mr Tunde Bakare', 'Alhaji Musa Bello', 'Mrs Funke Adeyemi', 'Mr Chinedu Eze'],
    pets: [
      { c: 0, name: 'Rex', species: 'Dog', breed: 'Boerboel', sex: 'male', age: 3, kg: 52, color: 'Fawn' },
      { c: 0, name: 'Mimi', species: 'Cat', breed: 'Domestic shorthair', sex: 'female', neutered: true, age: 2, kg: 3.8, color: 'Tabby' },
      { c: 1, name: 'Bingo', species: 'Dog', breed: 'Lhasa Apso', sex: 'male', age: 6, kg: 7.5, color: 'Cream' },
      { c: 2, name: 'Broiler flock (House 2)', species: 'Chicken', breed: 'Broiler', sex: 'unknown', age: 0.1, group: 500 },
      { c: 3, name: 'Bella', species: 'Dog', breed: 'German Shepherd', sex: 'female', age: 1, kg: 24, color: 'Black and tan' },
      { c: 4, name: 'Snowy', species: 'Rabbit', breed: 'New Zealand White', sex: 'female', age: 1, kg: 3.2, color: 'White' },
    ],
    money: 1, // prices below are in naira
  },
  SA: {
    profile: { headerName: 'Demo Veterinary Clinic', addressLine: '1 Sample Road', city: 'Riyadh', footerNote: 'Demo clinic — sample data only', paymentDetails: 'Demo only: no real account', locale: 'ar', zatca: { enabled: false, sellerNameAr: 'عيادة بيطرية تجريبية' } },
    clients: ['Mr Khalid Al-Harbi', 'Ms Noura Al-Qahtani', 'Mr Faisal Al-Otaibi', 'Ms Reem Al-Shehri', 'Mr Omar Al-Zahrani'],
    pets: [
      { c: 0, name: 'Luna', species: 'Cat', breed: 'Persian', sex: 'female', neutered: true, age: 3, kg: 4.1, color: 'White' },
      { c: 0, name: 'Simba', species: 'Cat', breed: 'British Shorthair', sex: 'male', age: 1, kg: 4.6, color: 'Grey' },
      { c: 1, name: 'Max', species: 'Dog', breed: 'German Shepherd', sex: 'male', age: 5, kg: 34, color: 'Black and tan' },
      { c: 2, name: 'Saqr', species: 'Falcon', breed: 'Saker falcon', sex: 'female', age: 4, kg: 1.1, color: 'Brown' },
      { c: 3, name: 'Coco', species: 'Dog', breed: 'Saluki', sex: 'female', age: 2, kg: 22, color: 'Cream' },
      { c: 4, name: 'Najm', species: 'Horse', breed: 'Arabian', sex: 'male', age: 8, kg: 420, color: 'Grey' },
    ],
    money: 1, // prices below are in riyals (second column)
  },
  GH: {
    profile: { headerName: 'Demo Veterinary Clinic', addressLine: '1 Sample Avenue', city: 'East Legon, Accra', footerNote: 'Demo clinic — sample data only', paymentDetails: 'Demo only: no real account', locale: 'en' },
    clients: ['Mrs Akua Mensah', 'Mr Kofi Boateng', 'Alhaji Ibrahim Mahama', 'Mrs Esi Owusu', 'Mr Yaw Asante'],
    pets: [
      { c: 0, name: 'Rex', species: 'Dog', breed: 'Boerboel', sex: 'male', age: 3, kg: 52, color: 'Fawn' },
      { c: 0, name: 'Mimi', species: 'Cat', breed: 'Domestic shorthair', sex: 'female', neutered: true, age: 2, kg: 3.8, color: 'Tabby' },
      { c: 1, name: 'Bingo', species: 'Dog', breed: 'Lhasa Apso', sex: 'male', age: 6, kg: 7.5, color: 'Cream' },
      { c: 2, name: 'Layer flock (Pen 1)', species: 'Chicken', breed: 'Layer', sex: 'female', age: 0.6, group: 800 },
      { c: 3, name: 'Bella', species: 'Dog', breed: 'German Shepherd', sex: 'female', age: 1, kg: 24, color: 'Black and tan' },
      { c: 4, name: 'Snowy', species: 'Rabbit', breed: 'New Zealand White', sex: 'female', age: 1, kg: 3.2, color: 'White' },
    ],
    money: 1, // prices: Nigerian figures converted to cedis (see px)
  },
};

// Ghana prices: the Nigerian figure in cedis (~₦100 = GH₵1), rounded the way a clinic would.
const cedis = (ng) => { const v = ng / 100; return v < 10 ? Math.round(v * 10) / 10 : v < 100 ? Math.round(v) : Math.round(v / 5) * 5; };

// [name, category, unit, cost NG, sell NG, cost SA, sell SA, qty, low-stock level, extras]
const PRODUCTS = [
  ['Amoxicillin 250 mg tablets', 'Antibiotics', 'tab', 60, 150, 0.8, 2, 240, 50],
  ['Meloxicam 1.5 mg/ml oral suspension', 'Pain relief', 'bottle', 3500, 6000, 35, 60, 14, 5],
  ['Ivermectin 1% injection 50 ml', 'Parasite control', 'vial', 4000, 7000, 40, 70, 3, 5], // low stock on purpose
  ['Rabies vaccine (1 dose)', 'Vaccines', 'dose', 2500, 5000, 30, 60, 30, 10, { batch: 'RB-2611', expiryDays: 40 }],
  ['DHPPi+L vaccine (1 dose)', 'Vaccines', 'dose', 3500, 7000, 40, 80, 25, 10, { batch: 'DH-2609', expiryDays: 200 }],
  ['Dewormer (praziquantel/pyrantel) tablet', 'Parasite control', 'tab', 400, 1000, 5, 12, 120, 30],
  ['Oxytetracycline LA 20% 100 ml', 'Antibiotics', 'vial', 3000, 5500, 30, 55, 8, 4],
  ["Ringer's lactate 500 ml", 'Fluids', 'bag', 900, 2000, 8, 18, 40, 10],
  ['Ketamine 50 mg/ml 10 ml', 'Anaesthesia', 'vial', 6000, 0, 60, 0, 6, 2, { controlled: true }],
  ['Premium dog food 2 kg', 'Pet food', 'bag', 7000, 10500, 45, 70, 12, 4],
  ['Cat litter 5 kg', 'Pet supplies', 'bag', 3000, 4500, 20, 32, 2, 3], // low stock on purpose
  ['Cotton wool 500 g', 'Consumables', 'roll', 1500, 0, 12, 0, 10, 3],
];

// [name, category, price NG, price SA]
const FEES = [
  ['Consultation', 'Consultation', 5000, 150], ['Recheck visit', 'Consultation', 3000, 80],
  ['Vaccination fee', 'Vaccination', 2000, 50], ['Spay (dog)', 'Surgery', 60000, 1200],
  ['Castration (cat)', 'Surgery', 25000, 500], ['Hospital stay (per day)', 'Hospital', 5000, 150],
  ['Wound dressing', 'Procedures', 4000, 100], ['Farm visit', 'House / farm calls', 15000, 400],
];

async function seedDemo(ownerId, cc) {
  const S = SAMPLE[cc]; const sa = cc === 'SA';
  const px = (ng, sar) => (sa ? sar : cc === 'GH' ? cedis(ng) : ng);
  const vet = ownerId; const now = Date.now();
  const ago = (days, h = 0) => new Date(now - days * DAY - h * 3600000);
  const ahead = (days, h = 0) => new Date(now + days * DAY + h * 3600000);
  const names = Object.fromEntries(Object.entries(DEMO_ROLES).map(([k, r]) => [k, r.names[cc]]));

  await model('BusinessProfile').updateOne({ owner: vet }, { $set: { ...S.profile } });
  const profile = await model('BusinessProfile').findOne({ owner: vet }).lean();

  // Stock and fee list
  const products = [];
  for (const [name, category, unit, cN, pN, cS, pS, qty, low, x = {}] of PRODUCTS) {
    const p = await model('Product').create({
      owner: vet, name, category, unit, costPrice: px(cN, cS), sellPrice: px(pN, pS), quantity: qty, lowStockThreshold: low,
      supplier: sa ? 'Sample Vet Supplies Co.' : 'Sample Vet Pharma Ltd', isControlled: !!x.controlled, trackBatches: !!x.batch,
    });
    if (x.batch) {
      await model('Batch').create({ owner: vet, product: p._id, productName: name, lotNumber: x.batch, expiryDate: ahead(x.expiryDays), quantity: qty, received: qty, costPrice: p.costPrice });
    }
    products.push(p);
  }
  // One supplier order already placed (shows "on order" on the reorder list)
  const iv = products.find((p) => p.name.startsWith('Ivermectin'));
  if (model('PurchaseOrder')) await model('PurchaseOrder').create({ owner: vet, number: `PO-${new Date().getFullYear()}-0001`, supplier: iv.supplier,
    lines: [{ product: iv._id, name: iv.name, unit: iv.unit, quantity: 10, unitCost: iv.costPrice }], createdByName: names.owner, createdAt: ago(1), updatedAt: ago(1) });
  await model('FeeItem').insertMany(FEES.map(([name, category, n, s]) => ({ owner: vet, name, category, price: px(n, s) })));
  const fee = (n) => { const f = FEES.find((x) => x[0] === n); return px(f[2], f[3]); };
  const prod = (start) => products.find((p) => p.name.startsWith(start));

  // Clients and patients (no phone numbers on purpose)
  const clients = await model('Client').insertMany(S.clients.map((name) => ({ vet, name, address: S.profile.city, notes: 'Sample client (demo).', createdByName: names.reception })));
  const pets = [];
  for (const p of S.pets) {
    pets.push(await model('Patient').create({
      vet, client: clients[p.c]._id, name: p.name, species: p.species, breed: p.breed, sex: p.sex, neutered: p.neutered,
      dob: new Date(now - p.age * 365 * DAY), weightKg: p.kg, color: p.color, isGroup: !!p.group, groupCount: p.group,
      createdByName: names.reception,
    }));
  }
  const [p0, p1, p2, p3, p4, p5] = pets;
  await model('Patient').updateOne({ _id: p2._id }, { $push: { problems: { title: 'Chronic skin allergy (atopic dermatitis)', status: 'chronic', since: ago(300), addedByName: names.vet } } });
  await model('Patient').updateOne({ _id: p2._id }, { $set: { allergies: 'Reacts to chicken-based food' } });

  // Visits
  // Sample visits fit each country's animals (SA: p0 is a cat, p2 a big dog, p3 a falcon).
  const w0 = S.pets[0].kg, cat0 = S.pets[0].species === 'Cat', w2 = S.pets[2].kg;
  const melox = cat0 ? { strength: 0.5, doseMgPerKg: 0.05 } : { strength: 1.5, doseMgPerKg: 0.1 };
  const meloxMg = Math.round(melox.doseMgPerKg * w0 * 0.96 * 100) / 100, meloxMl = Math.round((meloxMg / melox.strength) * 10) / 10;
  const amoxTabs = Math.max(0.5, Math.round((15 * w2) / 250 * 2) / 2);
  const visit = (pet, days, d) => ({ vet, patient: pet._id, client: pet.client, date: ago(days, 3), createdByName: names.vet, ...d });
  const visits = await model('TreatmentRecord').insertMany([
    visit(p0, 30, { visitType: 'Sick visit', reason: 'Limping on right hind leg for 2 days', weightKg: Math.round(w0 * 0.96 * 10) / 10, diagnosis: 'Soft tissue sprain, right stifle', diagnosisStatus: 'tentative',
      vitals: { temperatureC: 38.9, heartRate: cat0 ? 180 : 96, respiratoryRate: 24, mucousMembranes: 'Pink', crtSec: 2, painScore: 4, attitude: 'BAR' },
      prescriptions: [{ drug: 'Meloxicam', formulation: 'Oral suspension', strength: melox.strength, strengthUnit: 'mg/ml', doseMgPerKg: melox.doseMgPerKg, doseMg: meloxMg, amount: meloxMl, amountUnit: 'ml', weightUsedKg: Math.round(w0 * 0.96 * 10) / 10, route: 'Oral', frequency: 'Once daily with food', durationDays: 5 }],
      plan: 'Rest, short lead walks only. Recheck in 1 week.', ownerInstructions: 'Give meloxicam with food. Stop and call us if vomiting.', followUpDate: ago(23) }),
    visit(p0, 2, { visitType: 'Sick visit', reason: 'Vomiting and not eating since yesterday', weightKg: w0, diagnosis: 'Acute gastroenteritis', diagnosisStatus: 'tentative', differentials: cat0 ? ['Dietary indiscretion', 'Hairball', 'Foreign body (string)'] : ['Dietary indiscretion', 'Parvovirus', 'Foreign body'],
      vitals: { temperatureC: 39.6, heartRate: cat0 ? 210 : 120, respiratoryRate: 30, mucousMembranes: 'Tacky', crtSec: 2.5, hydration: '6% dehydrated', painScore: 3, attitude: 'QAR' },
      treatment: "IV Ringer's lactate, admitted for observation.", plan: 'Blood test (CBC). Admit, fluids, bland diet when vomiting stops.' }),
    visit(p2, 10, { visitType: 'Recheck', reason: 'Itchy skin flare-up', weightKg: w2, diagnosis: 'Atopic dermatitis flare', diagnosisStatus: 'confirmed',
      vitals: { temperatureC: 38.6, heartRate: 110, respiratoryRate: 22, attitude: 'BAR' },
      prescriptions: [{ drug: 'Amoxicillin', formulation: 'Tablet', strength: 250, strengthUnit: 'mg/tab', doseMgPerKg: 15, doseMg: Math.round(15 * w2 * 10) / 10, amount: amoxTabs, amountUnit: 'tab', weightUsedKg: w2, route: 'Oral', frequency: 'Twice daily', durationDays: 7 }],
      plan: 'Change to fish-based diet. Recheck in 3 weeks.', followUpDate: ahead(11) }),
    sa ? visit(p3, 5, { visitType: 'Sick visit', reason: 'Swelling under the right foot, not gripping the perch well', weightKg: S.pets[3].kg, diagnosis: 'Pododermatitis (bumblefoot), grade 2', diagnosisStatus: 'tentative',
      plan: 'Clean and bandage the foot, padded perch surfaces, recheck in 1 week.', followUpDate: ahead(2) }) :
    visit(p3, 5, { visitType: 'Farm visit', reason: 'Some birds coughing, water intake down', diagnosis: 'Suspected chronic respiratory disease (CRD)', diagnosisStatus: 'tentative',
      prescriptions: [{ drug: 'Oxytetracycline', formulation: 'Water-soluble', route: 'In drinking water', frequency: 'Daily', durationDays: 5, withdrawalMeatDays: 7 }],
      plan: 'Improve ventilation in the poultry house. Do not sell birds or eggs until the withdrawal period ends.' }),
    visit(p1, 60, { visitType: 'Vaccination', reason: 'Annual vaccines', weightKg: 3.8, vitals: { temperatureC: 38.4, attitude: 'BAR' }, plan: 'Next vaccines in 1 year.' }),
  ]);

  // Vaccines and deworming (some due soon / overdue so reminders have something to show)
  await model('VaccinationRecord').insertMany([
    { vet, patient: p0._id, client: p0.client, vaccineName: 'Rabies vaccine', doseGiven: '1 ml SC', batchNo: 'RB-2611', dateGiven: ago(358), nextDueDate: ahead(7), createdByName: names.vet },
    { vet, patient: p0._id, client: p0.client, vaccineName: 'DHPPi+L', doseGiven: '1 ml SC', batchNo: 'DH-2609', dateGiven: ago(370), nextDueDate: ago(5), createdByName: names.vet },
    { vet, patient: p4._id, client: p4.client, vaccineName: 'DHPPi+L (puppy 3rd dose)', doseGiven: '1 ml SC', dateGiven: ago(21), nextDueDate: ahead(344), createdByName: names.vet },
    { vet, patient: p4._id, client: p4.client, kind: 'deworming', vaccineName: 'Praziquantel/pyrantel', doseGiven: '1 tab', dateGiven: ago(85), nextDueDate: ahead(5), createdByName: names.vet },
    { vet, patient: p1._id, client: p1.client, vaccineName: 'Feline tricat + rabies', doseGiven: '1 ml SC', dateGiven: ago(60), nextDueDate: ahead(305), createdByName: names.vet },
  ]);

  // Lab: one finished abnormal result, one request waiting in the lab queue
  await model('LabResult').insertMany([
    { vet, patient: p2._id, client: p2.client, testName: 'Skin scraping', sampleType: 'Skin', results: 'No mites seen. Some yeast cells.', status: 'abnormal', performedAt: ago(10), resultAt: ago(10), seenAt: ago(10), technicianName: names.lab, createdByName: names.lab },
    { vet, patient: p0._id, client: p0.client, testName: 'Complete blood count (CBC)', sampleType: 'Blood (EDTA)', status: 'pending', performedAt: ago(0, 1), requestedAt: ago(0, 1), requestedByName: names.vet, urgent: true, notes: `Vomiting ${cat0 ? 'cat' : 'dog'}, check for infection`, createdByName: names.vet },
  ]);

  // Ward: admitted with fluid therapy + a treatment sheet (past doses ticked by the nurse)
  const oid = () => new mongoose.Types.ObjectId();
  const orders = [
    { _id: oid(), kind: 'fluids', name: "Ringer's lactate", dose: sa ? '10 ml/h' : '100 ml/h', route: 'IV', everyHours: 4, startAt: ago(2, 2), instructions: 'Check the drip and the IV line', orderedByName: names.vet },
    { _id: oid(), kind: 'medication', name: sa ? 'Maropitant 10 mg/ml' : 'Metoclopramide 5 mg/ml', dose: sa ? '0.4 ml' : '2 ml', route: sa ? 'SC' : 'IV', everyHours: sa ? 24 : 8, startAt: ago(2, 2), orderedByName: names.vet },
    { _id: oid(), kind: 'check', name: 'Temperature, pulse, breathing', everyHours: 6, startAt: ago(2, 1), orderedByName: names.vet },
    { _id: oid(), kind: 'feeding', name: 'Bland diet, small meal', everyHours: 8, startAt: ago(1, 6), orderedByName: names.vet },
    { _id: oid(), kind: 'medication', name: 'Meloxicam 1.5 mg/ml', dose: sa ? '0.3 ml' : '3.5 ml', route: 'PO', prn: true, startAt: ago(1), instructions: 'Only if painful; with food', orderedByName: names.vet },
  ];
  const doses = [];
  for (const o of orders) for (const t of dueTimes(o, ago(3), ago(0, 1.5))) doses.push({ order: o._id, dueAt: t, status: 'given', at: new Date(t.getTime() + 10 * 60000), byName: names.nurse });
  if (doses.length) Object.assign(doses[2], { status: 'skipped', note: 'Patient asleep, checked 1 h later instead' });
  await model('Hospitalization').create({
    orders, doses,
    vet, client: p0.client, patient: p0._id, reason: 'Acute gastroenteritis: IV fluids and observation', ward: 'Kennel 2', admittedAt: ago(2, 2),
    estimatedCost: px(45000, 900), createdByName: names.vet,
    dailyLogs: [
      { at: ago(2, 1), note: 'Admitted. IV line placed, fluids running.', temperature: 39.6, weightKg: w0, medication: sa ? "Ringer's lactate 10 ml/h" : "Ringer's lactate 100 ml/h", byName: names.vet },
      { at: ago(1, 4), note: 'No vomiting overnight. Drinking a little.', temperature: 39.0, medication: sa ? "Ringer's lactate 8 ml/h" : "Ringer's lactate 60 ml/h", feeding: 'Small bland meal, ate half', byName: names.vet },
      { at: ago(0, 2), note: 'Bright, ate full bland meal.', temperature: 38.7, feeding: 'Bland diet x3', byName: names.vet },
    ],
  });

  // Diary and today's patient flow board
  const today = (h) => new Date(localDayStart(profile.tzOffsetMinutes) .getTime() + h * 3600000);
  await model('Appointment').insertMany([
    { vet, patient: p4._id, client: p4.client, start: ago(0, 1), type: 'vaccination', reason: 'Booster vaccine', status: 'arrived', flowStage: 'waiting', checkedInAt: ago(0, 0.5), stageAt: ago(0, 0.5), flowLog: [{ stage: 'waiting', at: ago(0, 0.5), by: names.reception }], createdByName: names.reception },
    { vet, patient: p5._id, client: p5.client, start: ago(0, 1.5), type: 'consultation', reason: 'Not eating', priority: 'urgent', status: 'arrived', flowStage: 'in_consult', checkedInAt: ago(0, 1.2), stageAt: ago(0, 0.8), seenByName: names.vet, triage: { weightKg: S.pets[5].kg, temperatureC: sa ? 38.1 : 39.4, heartRate: sa ? 40 : 180, respiratoryRate: sa ? 14 : 48, mucousMembranes: 'Pink', crtSec: 2, painScore: 2, attitude: 'QAR', notes: 'Not eating for 1 day', byName: names.nurse, at: ago(0, 1) }, flowLog: [{ stage: 'waiting', at: ago(0, 1.2), by: names.reception }, { stage: 'in_consult', at: ago(0, 0.8), by: names.vet }], createdByName: names.reception },
    { vet, patient: p2._id, client: p2.client, start: today(15), type: 'recheck', reason: 'Skin recheck', status: 'confirmed', createdByName: names.reception },
    { vet, patient: p1._id, client: p1.client, start: today(16.5), type: 'consultation', reason: 'Spay consultation', status: 'booked', createdByName: names.reception },
    { vet, patient: p3._id, client: p3.client, start: ahead(1, 2), type: 'farm_visit', reason: 'Recheck flock after treatment', address: S.profile.city, callOutFee: fee('Farm visit'), status: 'booked', createdByName: names.reception },
    { vet, patient: p0._id, client: p0.client, start: ago(30), type: 'consultation', reason: 'Limping', status: 'done', createdByName: names.reception },
  ]);

  // An owner asked for a visit from the pet link (waits in Reception > Booking requests)
  await model('BookingRequest').create({ vet, patient: p1._id, client: p1.client, preferredDate: ahead(2), timeOfDay: 'morning', reason: 'Spay surgery: we would like a date', status: 'open' });
  if (model('OwnerUpdate')) await model('OwnerUpdate').create({ vet, patient: p1._id, client: p1.client, overall: 'better', eating: 'less',
    note: sa ? 'أفضل اليوم، يأكل قليلًا ويشرب جيدًا.' : 'Much brighter today. Eating a little, drinking well. Stitches look clean.', status: 'new' });

  // Estimate waiting for the owner's approval
  const est = [['Spay (dog)', fee('Spay (dog)')], ['Hospital stay (per day)', fee('Hospital stay (per day)')]];
  await model('Estimate').create({
    vet, patient: p4._id, client: p4.client, number: `EST-${new Date().getFullYear()}-0001`, title: 'Spay (ovariohysterectomy)',
    lines: est.map(([name, unitPrice]) => ({ name, unitPrice, quantity: 1 })), total: est.reduce((s, [, x]) => s + x, 0), variancePct: 10, validDays: 14,
    notes: 'Includes anaesthesia and one night in hospital.', status: 'draft', createdByName: names.vet,
  });

  // Bills: paid, part-paid (balance owed) and a shop sale
  const tax = profile.tax || {};
  const sale = async ({ days, client, patient, treatment, items = [], services = [], paid, method = 'cash', staffName }) => {
    const lines = items.map(([p, q]) => ({ product: p._id, productName: p.name, quantity: q, unitPrice: p.sellPrice, unitCost: p.costPrice, lineTotal: p.sellPrice * q }));
    const sv = services.map((n) => ({ name: n, quantity: 1, unitPrice: fee(n), lineTotal: fee(n) }));
    const subtotal = [...lines, ...sv].reduce((s, l) => s + l.lineTotal, 0);
    const rate = tax.enabled ? Number(tax.rate) || 0 : 0;
    const taxAmount = rate ? Math.round((tax.inclusive ? subtotal * rate / (100 + rate) : subtotal * rate / 100) * 100) / 100 : 0;
    const total = tax.inclusive || !rate ? subtotal : subtotal + taxAmount;
    const amountPaid = paid == null ? total : paid; const at = ago(days, 2);
    for (const [p, q] of items) await model('Product').updateOne({ _id: p._id }, { $inc: { quantity: -q } });
    return model('Sale').create({
      owner: vet, items: lines, serviceItems: sv.length ? sv : undefined, client: client || null, patient: patient || null, treatment: treatment || null,
      subtotal, total, costTotal: lines.reduce((s, l) => s + l.unitCost * l.quantity, 0), amountPaid,
      tax: { name: rate ? tax.name : null, rate, amount: taxAmount, inclusive: !!tax.inclusive },
      paymentMethod: amountPaid < total ? 'credit' : method, payments: amountPaid ? [{ amount: amountPaid, method, at, staffName }] : undefined,
      customerName: client ? S.clients[clients.findIndex((c) => String(c._id) === String(client))] : null, staffName,
      invoiceNo: await nextInvoiceNo(vet), invoiceUuid: newInvoiceUuid(), createdAt: at, updatedAt: at,
    });
  };
  await sale({ days: 30, client: p0.client, patient: p0._id, treatment: visits[0]._id, services: ['Consultation'], items: [[prod('Meloxicam'), 1]], method: 'transfer', staffName: names.cashier });
  await sale({ days: 10, client: p2.client, patient: p2._id, treatment: visits[2]._id, services: ['Recheck visit'], items: [[prod('Amoxicillin'), 7]], staffName: names.cashier });
  await sale({ days: 5, client: p3.client, patient: p3._id, treatment: visits[3]._id, services: ['Farm visit'], items: [[prod('Oxytetracycline'), 2]], paid: px(15000, 300), method: 'transfer', staffName: names.cashier });
  await sale({ days: 1, items: [[prod('Premium dog food'), 1], [prod('Dewormer'), 2]], method: 'card', staffName: names.cashier });
}
