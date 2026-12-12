// Read-only: accounts created in the last N hours (default 36). Prints role, flags, masked email.
import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
await mongoose.connect(process.env.MONGODB_URI);
const h = Number(process.argv[2] || 36);
const since = new Date(Date.now() - h * 3600e3);
const mask = e => (e || '').replace(/^(.).*?(@.*)$/, '$1***$2');
const us = await User.find({ createdAt: { $gte: since } }).select('name email role businessOnly createdAt lastLoginAt').sort({ createdAt: 1 }).lean();
us.forEach(u => console.log(u.createdAt.toISOString(), u.role, u.businessOnly ? 'BUSINESS-SUITE' : '-', u.name, mask(u.email)));
console.log('total', us.length, 'in last', h, 'h');
await mongoose.disconnect();
