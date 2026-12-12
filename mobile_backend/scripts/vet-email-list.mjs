// Read-only: list verified vets with no active Business Suite, not opted out, not demo/trial. Prints name + masked email.
import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import Professional from '../src/models/Professional.js';
import { resolveSegmentFilter } from '../src/services/notificationSegments.service.js';
await mongoose.connect(process.env.MONGODB_URI);
const f = await resolveSegmentFilter('business_addon_none_vet');
const verified = await Professional.distinct('userId', { role: 'vet', isVerified: true });
const users = await User.find({ ...f, _id: { $in: verified }, marketingOptOut: { $ne: true } }).select('name email').lean();
const out = users.filter(u => u.email && !/demo|trial|example\.|test/i.test(u.email));
const mask = e => e.replace(/^(.).*?(@.*)$/, '$1***$2');
out.forEach((u, i) => console.log(i + 1, u.name, mask(u.email)));
console.log('total', out.length, 'of', users.length);
if (process.argv[2]) (await import('fs')).writeFileSync(process.argv[2], JSON.stringify(out.map(u => ({ id: String(u._id), name: u.name, email: u.email }))));
await mongoose.disconnect();
