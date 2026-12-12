// Read-only: did prospects sign up / log in / use the Business Suite since the outreach (2026-12-11 14:00 UTC)?
import 'dotenv/config';
import mongoose from 'mongoose';
import fs from 'fs';
const base = '../src/models/';
const User = (await import(base + 'User.js')).default;
const Product = (await import(base + 'Product.js')).default;
const Sale = (await import(base + 'Sale.js')).default;
const Patient = (await import(base + 'Patient.js')).default;
await mongoose.connect(process.env.MONGODB_URI);
const since = new Date('2026-12-11T14:00:00Z');
const list = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const mask = e => e.replace(/^(.).*?(@.*)$/, '$1***$2');
console.log('--- 22 emailed vets: activity since outreach ---');
for (const u of list) {
  const d = await User.findById(u.id).select('lastLoginAt businessAddon').lean();
  const [p, s, pt] = await Promise.all([Product.countDocuments({ owner: u.id, createdAt: { $gte: since } }), Sale.countDocuments({ owner: u.id, createdAt: { $gte: since } }), Patient.countDocuments({ vet: u.id, createdAt: { $gte: since } })]);
  const login = d?.lastLoginAt && d.lastLoginAt >= since;
  if (login || p || s || pt || (d?.businessAddon?.activeUntil > new Date())) console.log(u.name, mask(u.email), { login: d?.lastLoginAt, products: p, sales: s, patients: pt, addon: d?.businessAddon?.activeUntil });
}
console.log('--- new accounts since outreach ---');
const nu = await User.find({ createdAt: { $gte: since } }).select('name email role businessOnly createdAt').lean();
nu.forEach(x => console.log(x.createdAt.toISOString(), x.role, x.businessOnly ? 'BUSINESS-SUITE' : '', x.name, mask(x.email || '')));
console.log('new accounts:', nu.length);
await mongoose.disconnect();
