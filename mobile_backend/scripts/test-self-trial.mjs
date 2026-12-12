// Test for POST /business/trial/self using a temporary user that is deleted at the end.
import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import BusinessProfile from '../src/models/BusinessProfile.js';
const { startSelfTrial, getBusinessStatus } = await import('../src/api/business.controller.js');
await mongoose.connect(process.env.MONGODB_URI);
const call = (fn, req) => new Promise((resolve) => { const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } }; fn(req, res); });
let ok = 0, bad = 0; const check = (name, cond) => { cond ? ok++ : bad++; console.log(cond ? 'PASS' : 'FAIL', name); };
const u = await User.create({ name: 'Self Trial Test Clinic', email: `selftrial-${Date.now()}@test.xpressvet.invalid`, password: 'x', role: 'vet', supabaseId: 'test-' + Date.now() });
try {
  let s = await call(getBusinessStatus, { user: { _id: u._id }, body: {} });
  check('fresh vet: canStartTrial true', s.body.data?.canStartTrial === true);
  check('fresh vet: free plan', s.body.data?.planTier === 'free');
  const staff = await call(startSelfTrial, { user: { _id: u._id }, staffActor: { _id: 'x', permissions: {} }, body: {} });
  check('staff cannot start trial (403)', staff.code === 403);
  const [a, b] = await Promise.all([call(startSelfTrial, { user: { _id: u._id }, body: {} }), call(startSelfTrial, { user: { _id: u._id }, body: {} })]);
  check('double tap: exactly one succeeds', [a.code, b.code].sort().join() === '200,409');
  s = await call(getBusinessStatus, { user: { _id: u._id }, body: {} });
  check('after: Clinic plan', s.body.data?.planTier === 'clinic');
  check('after: 30 days left', s.body.data?.daysRemaining === 30);
  check('after: onSelfTrial banner', s.body.data?.onSelfTrial === true);
  check('after: canStartTrial false', s.body.data?.canStartTrial === false);
  check('profile created', !!(await BusinessProfile.exists({ owner: u._id })));
  // old expired admin gift still allows trial — checked on a second user below
  await User.updateOne({ _id: u._id }, { $set: { 'businessAddon.activeUntil': new Date(Date.now() - 86400000), 'plan.activeUntil': new Date(Date.now() - 86400000) } });
  const again = await call(startSelfTrial, { user: { _id: u._id }, body: {} });
  check('after trial expires: cannot start again (409)', again.code === 409);
  s = await call(getBusinessStatus, { user: { _id: u._id }, body: {} });
  check('expired: back to free, no button', s.body.data?.planTier === 'free' && s.body.data?.canStartTrial === false);
  const g = await User.create({ name: 'Gift Test', email: `gift-${Date.now()}@test.xpressvet.invalid`, password: 'x', role: 'vet', supabaseId: 'testg-' + Date.now(), businessAddon: { activeUntil: new Date(Date.now() - 50 * 86400000), lastPaymentReference: 'admin-trial-2026-10-11' } });
  const p = await User.create({ name: 'Paid Test', email: `paid-${Date.now()}@test.xpressvet.invalid`, password: 'x', role: 'vet', supabaseId: 'testp-' + Date.now(), businessAddon: { activeUntil: new Date(Date.now() - 5 * 86400000), lastPaymentReference: 'PSK_real_123' } });
  try {
    const gs = await call(getBusinessStatus, { user: { _id: g._id }, body: {} });
    check('expired Oct gift: button shows', gs.body.data?.canStartTrial === true);
    const gt = await call(startSelfTrial, { user: { _id: g._id }, body: {} });
    check('expired Oct gift: trial starts', gt.code === 200);
    const ps = await call(getBusinessStatus, { user: { _id: p._id }, body: {} });
    check('past paying customer: no button', ps.body.data?.canStartTrial === false);
    const pt = await call(startSelfTrial, { user: { _id: p._id }, body: {} });
    check('past paying customer: blocked (409)', pt.code === 409);
  } finally { await BusinessProfile.deleteMany({ owner: { $in: [g._id, p._id] } }); await User.deleteMany({ _id: { $in: [g._id, p._id] } }); }
} finally {
  await BusinessProfile.deleteMany({ owner: u._id }); await User.deleteOne({ _id: u._id });
  console.log(`${ok} passed, ${bad} failed (test account removed)`);
  await mongoose.disconnect();
}
