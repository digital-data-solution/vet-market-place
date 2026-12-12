// Read-only: how many of the emailed vets would see the Start free trial button.
import 'dotenv/config';
import mongoose from 'mongoose';
import fs from 'fs';
import User from '../src/models/User.js';
await mongoose.connect(process.env.MONGODB_URI);
const list = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const now = Date.now(); const real = r => !!r && !/^admin/i.test(String(r));
let yes = 0; const no = [];
for (const x of list) {
  const u = await User.findById(x.id).select('businessTrialUsedAt businessAddon plan').lean();
  const active = (u.businessAddon?.activeUntil && +new Date(u.businessAddon.activeUntil) > now) || (u.plan?.tier && u.plan.tier !== 'free' && u.plan.activeUntil && +new Date(u.plan.activeUntil) > now);
  const ok = !u.businessTrialUsedAt && !active && !real(u.businessAddon?.lastPaymentReference) && !real(u.plan?.lastPaymentReference);
  ok ? yes++ : no.push({ name: x.name, ref: u.businessAddon?.lastPaymentReference, planRef: u.plan?.lastPaymentReference, active });
}
console.log('eligible', yes, 'of', list.length); no.forEach(n => console.log('NOT', JSON.stringify(n)));
await mongoose.disconnect();
