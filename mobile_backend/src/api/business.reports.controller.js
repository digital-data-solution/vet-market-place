// ─────────────────────────────────────────────────────────────────────────────
// BUSINESS REPORTS — receipts, daily transaction view + CSV, one-tap day close
// with cash reconciliation, and monthly balancing.
//
// Day boundaries respect the shop's timezone (BusinessProfile.tzOffsetMinutes,
// default +60 = WAT) so "today" and each day's close never bleed across UTC
// midnight. Auth via businessAuth (owner OR staff token); reads require the
// viewReports permission (owner always passes). Isolated by owner on every query.
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import Sale from '../models/Sale.js';
import User from '../models/User.js';
import BusinessProfile from '../models/BusinessProfile.js';
import DayClose from '../models/DayClose.js';
import Professional from '../models/Professional.js';
import Patient from '../models/Patient.js';
import CreditNote from '../models/CreditNote.js';
import QRCode from 'qrcode';
import { isSaudiVat, zatcaReadiness } from '../lib/zatca.js';
import { ZatcaDevice, onboard, phase2Missing, reportDoc, resubmitRejected } from '../lib/zatca/device.js';
import logger from '../lib/logger.js';
import { resolveEntitlements, MODULES } from '../config/entitlements.js';

const BUSINESS_ROLES = ['shop_owner', 'vet', 'kennel_owner'];

// Resolve the owner tenant + staff actor set by businessAuth. Returns
// { ownerId, staff } or null (after sending an error).
async function ctxFor(req, res, { needReports = false } = {}) {
  const ownerId = req.businessOwnerId || req.user?._id || req.user?.id;
  if (!ownerId) { res.status(401).json({ success: false, message: 'Not authorized.' }); return null; }
  if (!req.staffActor) {
    const user = await User.findById(ownerId).select('role');
    if (!user || !BUSINESS_ROLES.includes(user.role)) {
      res.status(403).json({ success: false, message: 'Business reports are for shops, vets and kennels.' });
      return null;
    }
  } else if (needReports && !req.staffActor.permissions?.viewReports) {
    res.status(403).json({ success: false, message: "You don't have permission to view reports. Ask the owner." });
    return null;
  }
  return { ownerId: String(ownerId), staff: req.staffActor || null };
}

// ── timezone-aware day helpers ───────────────────────────────────────────────
function tzString(min) {
  const sign = min >= 0 ? '+' : '-';
  const a = Math.abs(min);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}
function todayStr(offsetMin) {
  return new Date(Date.now() + offsetMin * 60000).toISOString().slice(0, 10);
}
function dayRange(dateStr, offsetMin) {
  const start = new Date(new Date(`${dateStr}T00:00:00.000Z`).getTime() - offsetMin * 60000);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}
function monthRange(ym, offsetMin) {
  const [y, m] = ym.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1) - offsetMin * 60000);
  const end   = new Date(Date.UTC(y, m, 1) - offsetMin * 60000);
  return { start, end };
}
async function offsetFor(ownerId) {
  const p = await BusinessProfile.findOne({ owner: ownerId }).select('tzOffsetMinutes').lean();
  return typeof p?.tzOffsetMinutes === 'number' ? p.tzOffsetMinutes : 60;
}
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function sendCsv(res, filename, rows) {
  const csv = rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send('﻿' + csv); // BOM so Excel reads UTF-8/₦ correctly
}

async function summariseDay(ownerId, start, end) {
  const owner = new mongoose.Types.ObjectId(ownerId);
  const sales = await Sale.find({ owner, createdAt: { $gte: start, $lt: end } }).sort({ createdAt: 1 }).lean();
  const totals = { salesCount: sales.length, gross: 0, discountTotal: 0, taxTotal: 0, net: 0, costTotal: 0, profit: 0 };
  const byMethod = { cash: 0, transfer: 0, card: 0, wallet: 0, credit: 0 };
  const staffMap = new Map();
  for (const s of sales) {
    totals.gross += s.subtotal || 0;
    totals.discountTotal += s.discount || 0;
    totals.taxTotal += s.tax?.amount || 0;
    totals.net += s.total || 0;
    totals.costTotal += s.costTotal || 0;
    if (byMethod[s.paymentMethod] !== undefined) byMethod[s.paymentMethod] += s.total || 0;
    const k = s.staffName || 'Owner';
    const cur = staffMap.get(k) || { staffName: k, count: 0, revenue: 0 };
    cur.count += 1; cur.revenue += s.total || 0;
    staffMap.set(k, cur);
  }
  // Tax collected belongs to the government, not the business — exclude it from profit.
  // Credit notes issued this day reverse earlier invoices.
  const credits = await CreditNote.find({ owner, createdAt: { $gte: start, $lt: end } }).lean();
  totals.creditNotes = credits.length;
  totals.creditTotal = credits.reduce((n, c) => n + (c.total || 0), 0);
  totals.net -= totals.creditTotal;
  totals.taxTotal -= credits.reduce((n, c) => n + (c.tax?.amount || 0), 0);
  totals.costTotal -= credits.reduce((n, c) => n + (c.costTotal || 0), 0);
  totals.profit = totals.net - totals.costTotal - totals.taxTotal;
  return { sales, credits, totals, byMethod, byStaff: [...staffMap.values()].sort((a, b) => b.revenue - a.revenue) };
}

// ── BUSINESS PROFILE (receipt identity) ──────────────────────────────────────
export const getBusinessProfile = async (req, res) => {
  const ctx = await ctxFor(req, res);
  if (!ctx) return;
  try {
    const [profile, user] = await Promise.all([
      BusinessProfile.findOne({ owner: ctx.ownerId }).lean(),
      User.findById(ctx.ownerId).select('profileImage').lean().catch(() => null),
    ]);
    const base = profile || { owner: ctx.ownerId, tzOffsetMinutes: 60, footerNote: 'Thank you for your patronage!' };
    // Shown in Receipt Settings: what prints when no logo is uploaded there.
    res.json({ success: true, data: { ...base, profilePhotoUrl: user?.profileImage || null } });
  } catch (error) {
    logger.error('Get business profile error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load business profile.' });
  }
};

export const updateBusinessProfile = async (req, res) => {
  const ctx = await ctxFor(req, res);
  if (!ctx) return;
  if (ctx.staff) return res.status(403).json({ success: false, message: 'Only the owner can edit receipt settings.' });
  try {
    const set = {};
    for (const k of ['headerName', 'logoUrl', 'signatureUrl', 'addressLine', 'phone', 'email', 'footerNote', 'receiptPrefix', 'currency', 'currencySymbol', 'locale', 'city', 'country', 'website', 'paymentDetails']) {
      if (req.body[k] !== undefined) set[k] = req.body[k];
    }
    if (req.body.paperSize !== undefined) set.paperSize = ['a4', '80mm', '58mm'].includes(req.body.paperSize) ? req.body.paperSize : 'a4';
    if (req.body.tzOffsetMinutes !== undefined && !isNaN(Number(req.body.tzOffsetMinutes))) set.tzOffsetMinutes = Number(req.body.tzOffsetMinutes);
    if (req.body.zatca && typeof req.body.zatca === 'object') {
      const z = req.body.zatca; const str = (v, n) => (v === undefined || v === null ? null : String(v).trim().slice(0, n) || null);
      set.zatca = {
        enabled: !!z.enabled, sellerNameAr: str(z.sellerNameAr, 120), crNumber: str(z.crNumber, 20),
        buildingNo: str(z.buildingNo, 10), street: str(z.street, 120), district: str(z.district, 120), city: str(z.city, 80), postalCode: str(z.postalCode, 10),
      };
      if (set.zatca.enabled) {
        const t = set.tax || (await BusinessProfile.findOne({ owner: ctx.ownerId }).select('tax').lean())?.tax || {};
        if (!isSaudiVat(t.number)) return res.status(400).json({ success: false, message: 'To switch on Saudi e-invoicing, enter your 15-digit VAT number (starts and ends with 3).' });
        if (!t.enabled || Number(t.rate) !== 15) return res.status(400).json({ success: false, message: 'Saudi e-invoicing needs VAT switched on at 15%.' });
      }
    }

    // Tax is self-service — the business owns it. Normalise + clamp what they send.
    if (req.body.tax && typeof req.body.tax === 'object') {
      const t = req.body.tax;
      const rate = Math.min(100, Math.max(0, Number(t.rate) || 0));
      set.tax = {
        enabled:   !!t.enabled,
        name:      (t.name || 'VAT').toString().slice(0, 20),
        rate,
        number:    t.number ? t.number.toString().slice(0, 40) : null,
        inclusive: !!t.inclusive,
      };
    }

    const profile = await BusinessProfile.findOneAndUpdate({ owner: ctx.ownerId }, { $set: set }, { new: true, upsert: true, setDefaultsOnInsert: true });
    res.json({ success: true, data: profile });
  } catch (error) {
    logger.error('Update business profile error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to save business profile.' });
  }
};

// ── RECEIPT (data for a printable/shareable receipt) ─────────────────────────
/**
 * The letterhead for receipts, invoices and statements. Receipt Settings win;
 * anything left blank falls back to what the business registered on its
 * listing, so no document ever goes out nameless.
 */
export async function businessIdentity(ownerId) {
  const [profile, pro, user] = await Promise.all([
    BusinessProfile.findOne({ owner: ownerId }).lean(),
    Professional.findOne({ userId: ownerId }).select('name businessName address phone email vcnNumber role').lean().catch(() => null),
    User.findById(ownerId).select('profileImage').lean().catch(() => null),
  ]);
  const proAddress = typeof pro?.address === 'string' ? pro.address : null;
  return { profile, business: {
    // Logo: the one uploaded in Receipt Settings, else the profile picture
    // (most clinics use their logo as their profile picture).
    headerName: profile?.headerName || pro?.businessName || pro?.name || null, logoUrl: profile?.logoUrl || user?.profileImage || null,
    logoSource: profile?.logoUrl ? 'receipt_settings' : user?.profileImage ? 'profile_photo' : null,
    addressLine: profile?.addressLine || proAddress, phone: profile?.phone || pro?.phone || null,
    email: profile?.email || pro?.email || null, footerNote: profile?.footerNote || 'Thank you for your patronage!',
    paymentDetails: profile?.paymentDetails || null,
    paperSize: profile?.paperSize || 'a4',
    signatureUrl: profile?.signatureUrl || null,
    vetName: pro?.role === 'vet' ? pro.name || null : null, vcnNumber: pro?.role === 'vet' ? pro.vcnNumber || null : null,
    city: profile?.city || null, country: profile?.country || null, website: profile?.website || null,
    currency: profile?.currency || 'NGN', currencySymbol: profile?.currencySymbol || '₦', locale: profile?.locale || 'en',
    tzOffsetMinutes: profile?.tzOffsetMinutes ?? null,
    tax: profile?.tax?.enabled ? { name: profile.tax.name || 'VAT', number: profile.tax.number || null, rate: profile.tax.rate || 0, inclusive: !!profile.tax.inclusive } : null,
  } };
}

export const getReceipt = async (req, res) => {
  const ctx = await ctxFor(req, res);
  if (!ctx) return;
  try {
    const sale = await Sale.findOne({ _id: req.params.saleId, owner: ctx.ownerId }).lean();
    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found.' });
    const [{ profile, business }, patient] = await Promise.all([
      businessIdentity(ctx.ownerId),
      sale.patient ? Patient.findOne({ _id: sale.patient, vet: ctx.ownerId }).select('name species breed').lean().catch(() => null) : null,
    ]);
    const prefix = profile?.receiptPrefix ? `${profile.receiptPrefix}-` : '';
    const receiptNo = `${prefix}${String(sale._id).slice(-6).toUpperCase()}`;
    let zatca = null; let creditNote = null;
    if (sale.zatca?.qr) {
      zatca = {
        qrDataUrl: await QRCode.toDataURL(sale.zatca.qr, { margin: 1, width: 260 }),
        signed: !!sale.zatca.hash, reportStatus: sale.zatca.report?.status || null,
        invoiceNo: sale.invoiceNo, uuid: sale.invoiceUuid, issuedAt: sale.zatca.issuedAt,
        sellerNameAr: profile?.zatca?.sellerNameAr || null, vatNumber: profile?.tax?.number || null, crNumber: profile?.zatca?.crNumber || null,
        address: [profile?.zatca?.buildingNo, profile?.zatca?.street, profile?.zatca?.district, profile?.zatca?.city, profile?.zatca?.postalCode].filter(Boolean).join(', ') || null,
      };
    }
    if (sale.creditNote) {
      const cn = await CreditNote.findOne({ _id: sale.creditNote, owner: ctx.ownerId }).lean();
      if (cn) creditNote = { _id: cn._id, invoiceNo: cn.invoiceNo, reason: cn.reason, total: cn.total, refunded: cn.refunded, createdAt: cn.createdAt,
        qrDataUrl: cn.zatca?.qr ? await QRCode.toDataURL(cn.zatca.qr, { margin: 1, width: 260 }) : null,
        signed: !!cn.zatca?.hash, reportStatus: cn.zatca?.report?.status || null };
    }
    res.json({ success: true, data: {
      patient: patient ? { name: patient.name, species: patient.species || null, breed: patient.breed || null } : null,
      business, zatca, creditNote,
      receiptNo: sale.invoiceNo ? `${prefix}${String(sale.invoiceNo).padStart(6, '0')}` : receiptNo, sale,
    } });
  } catch (error) {
    logger.error('Get receipt error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load receipt.' });
  }
};

// ── DAY VIEW + CSV ───────────────────────────────────────────────────────────
export const getDay = async (req, res) => {
  const ctx = await ctxFor(req, res, { needReports: true });
  if (!ctx) return;
  try {
    const offset = await offsetFor(ctx.ownerId);
    const dateStr = (req.query.date || todayStr(offset)).slice(0, 10);
    const { start, end } = dayRange(dateStr, offset);
    const day = await summariseDay(ctx.ownerId, start, end);
    const closed = await DayClose.findOne({ owner: ctx.ownerId, dateStr }).lean();
    res.json({ success: true, data: { dateStr, ...day, closed: closed || null } });
  } catch (error) {
    logger.error('Get day error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load the day.' });
  }
};

export const getDayCsv = async (req, res) => {
  const ctx = await ctxFor(req, res, { needReports: true });
  if (!ctx) return;
  try {
    const offset = await offsetFor(ctx.ownerId);
    const dateStr = (req.query.date || todayStr(offset)).slice(0, 10);
    const { start, end } = dayRange(dateStr, offset);
    const { sales } = await summariseDay(ctx.ownerId, start, end);
    const rows = [['Time', 'Receipt', 'Items', 'Subtotal', 'Discount', 'Tax', 'Total', 'Payment', 'Staff', 'Customer', 'Phone']];
    for (const s of sales) {
      rows.push([
        new Date(s.createdAt).toISOString(),
        String(s._id).slice(-6).toUpperCase(),
        (s.items || []).map((i) => `${i.quantity}x ${i.productName}`).join('; '),
        s.subtotal || 0, s.discount || 0, s.tax?.amount || 0, s.total || 0,
        s.paymentMethod || '', s.staffName || 'Owner', s.customerName || '', s.customerPhone || '',
      ]);
    }
    sendCsv(res, `sales-${dateStr}.csv`, rows);
  } catch (error) {
    logger.error('Get day csv error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to export CSV.' });
  }
};

// ── DAY CLOSE (Z report) with cash reconciliation ────────────────────────────
export const closeDay = async (req, res) => {
  const ctx = await ctxFor(req, res, { needReports: true });
  if (!ctx) return;
  try {
    const offset = await offsetFor(ctx.ownerId);
    const dateStr = (req.body.date || todayStr(offset)).slice(0, 10);
    const { start, end } = dayRange(dateStr, offset);
    const { totals, byMethod, byStaff } = await summariseDay(ctx.ownerId, start, end);

    const openingFloat = Math.max(0, Number(req.body.openingFloat) || 0);
    const expectedCash = openingFloat + byMethod.cash;
    const hasCount = req.body.countedCash !== undefined && req.body.countedCash !== null && req.body.countedCash !== '';
    const countedCash = hasCount ? Number(req.body.countedCash) : null;
    const variance = hasCount ? countedCash - expectedCash : 0;

    const doc = {
      owner: ctx.ownerId, dateStr,
      salesCount: totals.salesCount, gross: totals.gross, discountTotal: totals.discountTotal,
      net: totals.net, costTotal: totals.costTotal, profit: totals.profit,
      byMethod, byStaff,
      openingFloat, expectedCash, countedCash, variance,
      closedByName: ctx.staff?.name || 'Owner', closedAt: new Date(),
      note: req.body.note || null,
    };
    const close = await DayClose.findOneAndUpdate({ owner: ctx.ownerId, dateStr }, { $set: doc }, { new: true, upsert: true, setDefaultsOnInsert: true });
    res.json({ success: true, data: close });
  } catch (error) {
    logger.error('Close day error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to close the day.' });
  }
};

export const listDayCloses = async (req, res) => {
  const ctx = await ctxFor(req, res, { needReports: true });
  if (!ctx) return;
  try {
    const filter = { owner: ctx.ownerId };
    if (req.query.ym) filter.dateStr = { $regex: `^${req.query.ym}` };
    const closes = await DayClose.find(filter).sort({ dateStr: -1 }).limit(120).lean();
    res.json({ success: true, data: closes });
  } catch (error) {
    logger.error('List day closes error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load day closes.' });
  }
};

// ── MONTHLY BALANCING ────────────────────────────────────────────────────────
async function monthRollup(ownerId, ym, offset) {
  const owner = new mongoose.Types.ObjectId(ownerId);
  const { start, end } = monthRange(ym, offset);
  const tz = tzString(offset);
  const perDay = await Sale.aggregate([
    { $match: { owner, createdAt: { $gte: start, $lt: end } } },
    { $group: {
      _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tz } },
      salesCount: { $sum: 1 }, net: { $sum: '$total' }, cost: { $sum: '$costTotal' }, discount: { $sum: '$discount' }, tax: { $sum: '$tax.amount' },
    } },
    { $sort: { _id: 1 } },
  ]);
  // Credit notes (cancelled invoices) come off the day they were issued.
  const cnPerDay = await CreditNote.aggregate([
    { $match: { owner, createdAt: { $gte: start, $lt: end } } },
    { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tz } }, total: { $sum: '$total' }, cost: { $sum: '$costTotal' }, tax: { $sum: '$tax.amount' } } },
  ]);
  const cnMap = Object.fromEntries(cnPerDay.map((c) => [c._id, c]));
  for (const c of cnPerDay) if (!perDay.some((d) => d._id === c._id)) perDay.push({ _id: c._id, salesCount: 0, net: 0, cost: 0, discount: 0, tax: 0 });
  perDay.sort((a, b) => (a._id < b._id ? -1 : 1));
  const days = perDay.map((d) => {
    const c = cnMap[d._id] || { total: 0, cost: 0, tax: 0 };
    const net = d.net - c.total; const tax = (d.tax || 0) - (c.tax || 0); const cost = d.cost - c.cost;
    return { dateStr: d._id, salesCount: d.salesCount, net, discount: d.discount, tax, credits: c.total, profit: net - cost - tax };
  });
  const totals = days.reduce((t, d) => ({ salesCount: t.salesCount + d.salesCount, net: t.net + d.net, profit: t.profit + d.profit, discount: t.discount + d.discount, tax: t.tax + d.tax }),
    { salesCount: 0, net: 0, profit: 0, discount: 0, tax: 0 });
  return { days, totals };
}

export const getMonth = async (req, res) => {
  const ctx = await ctxFor(req, res, { needReports: true });
  if (!ctx) return;
  try {
    const offset = await offsetFor(ctx.ownerId);
    const ym = (req.query.ym || todayStr(offset).slice(0, 7)).slice(0, 7);
    const { days, totals } = await monthRollup(ctx.ownerId, ym, offset);
    const closes = await DayClose.find({ owner: ctx.ownerId, dateStr: { $regex: `^${ym}` } }).select('dateStr variance closedAt closedByName').lean();
    const closedMap = Object.fromEntries(closes.map((c) => [c.dateStr, c]));
    res.json({ success: true, data: { ym, totals, days: days.map((d) => ({ ...d, close: closedMap[d.dateStr] || null })) } });
  } catch (error) {
    logger.error('Get month error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load month.' });
  }
};

export const getMonthCsv = async (req, res) => {
  const ctx = await ctxFor(req, res, { needReports: true });
  if (!ctx) return;
  try {
    const offset = await offsetFor(ctx.ownerId);
    const ym = (req.query.ym || todayStr(offset).slice(0, 7)).slice(0, 7);
    const { days, totals } = await monthRollup(ctx.ownerId, ym, offset);
    const rows = [['Date', 'Sales', 'Discount', 'Tax', 'Net', 'Profit']];
    for (const d of days) rows.push([d.dateStr, d.salesCount, d.discount, d.tax, d.net, d.profit]);
    rows.push(['TOTAL', totals.salesCount, totals.discount, totals.tax, totals.net, totals.profit]);
    sendCsv(res, `monthly-${ym}.csv`, rows);
  } catch (error) {
    logger.error('Get month csv error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to export monthly CSV.' });
  }
};

// ── SETTINGS HUB (one call powers the self-service Settings screen) ───────────
// Returns: which modules this account can use (entitlements), the business
// profile (identity/tax/currency/tz), a profile-completion breakdown for the VIP
// progress bar, any negotiated custom price, and whether an owner PIN is set.
export const getSettings = async (req, res) => {
  const ctx = await ctxFor(req, res);
  if (!ctx) return;
  try {
    const user = await User.findById(ctx.ownerId)
      .select('name email role entitlements customPricing ownerPinHash plan businessAddon').lean();
    if (!user) return res.status(404).json({ success: false, message: 'Account not found.' });
    const profile = await BusinessProfile.findOne({ owner: ctx.ownerId }).lean();
    const ent = resolveEntitlements(user);

    // Completion steps for the progress bar — each is a concrete "do this next".
    const p = profile || {};
    const steps = [
      { key: 'name',     label: 'Business name',        done: !!p.headerName },
      { key: 'logo',     label: 'Upload your logo',     done: !!p.logoUrl },
      { key: 'address',  label: 'Business address',     done: !!p.addressLine },
      { key: 'phone',    label: 'Contact phone',        done: !!p.phone },
      { key: 'currency', label: 'Currency & country',   done: !!p.country },
      { key: 'tax',      label: 'Set up tax',           done: !!(p.tax && (p.tax.enabled || p.tax.number)) },
      { key: 'pin',      label: 'Set an owner PIN',      done: !!user.ownerPinHash },
    ];
    const doneCount = steps.filter((s) => s.done).length;
    const percent = Math.round((doneCount / steps.length) * 100);

    // Only the owner sees pricing/PIN detail; staff just need the module map.
    const isStaff = !!ctx.staff;
    res.json({ success: true, data: {
      account: { name: user.name, email: user.email, role: user.role },
      entitlements: ent,                 // { provisioned, modules:{key:bool} }
      moduleCatalog: MODULES,            // labels/descriptions for rendering
      profile: profile || { owner: ctx.ownerId, tzOffsetMinutes: 60 },
      completion: { steps, doneCount, total: steps.length, percent },
      customPricing: !isStaff && user.customPricing?.active ? user.customPricing : null,
      ownerPinSet: !!user.ownerPinHash,
      isStaff,
    } });
  } catch (error) {
    logger.error('Get settings error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load settings.' });
  }
};

// POST /reports/owner-pin  { pin, currentPin? } — owner sets/changes their PIN.
// A 4–8 digit numeric PIN. If a PIN already exists, currentPin must match.
export const setOwnerPin = async (req, res) => {
  const ctx = await ctxFor(req, res);
  if (!ctx) return;
  if (ctx.staff) return res.status(403).json({ success: false, message: 'Only the owner can set the owner PIN.' });
  try {
    const pin = String(req.body.pin || '').trim();
    if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ success: false, message: 'PIN must be 4 to 8 digits.' });

    const user = await User.findById(ctx.ownerId).select('+ownerPinHash');
    if (!user) return res.status(404).json({ success: false, message: 'Account not found.' });
    if (user.ownerPinHash) {
      const current = String(req.body.currentPin || '');
      const ok = await bcrypt.compare(current, user.ownerPinHash);
      if (!ok) return res.status(403).json({ success: false, message: 'Current PIN is incorrect.' });
    }
    user.ownerPinHash = await bcrypt.hash(pin, 10);
    await user.save();
    res.json({ success: true, message: 'Owner PIN saved.' });
  } catch (error) {
    logger.error('Set owner pin error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to save PIN.' });
  }
};

// POST /reports/verify-owner-pin  { pin } — quick unlock check on a shared device.
export const verifyOwnerPin = async (req, res) => {
  const ctx = await ctxFor(req, res);
  if (!ctx) return;
  try {
    const user = await User.findById(ctx.ownerId).select('+ownerPinHash');
    if (!user?.ownerPinHash) return res.status(400).json({ success: false, message: 'No owner PIN set.' });
    const ok = await bcrypt.compare(String(req.body.pin || ''), user.ownerPinHash);
    res.json({ success: true, data: { ok } });
  } catch (error) {
    logger.error('Verify owner pin error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to verify PIN.' });
  }
};


// ── ZATCA phase 2 (Fatoora) connection ──────────────────────────────────────
const zatcaView = async (ownerId) => {
  const [profile, device] = await Promise.all([
    BusinessProfile.findOne({ owner: ownerId }).select('tax zatca headerName').lean(),
    ZatcaDevice.findOne({ owner: ownerId }).lean(),
  ]);
  const since = device?.onboardedAt || new Date(0);
  const [reported, pending, rejected] = await Promise.all(['REPORTED', 'PENDING', 'REJECTED'].map(async (st) =>
    (await Sale.countDocuments({ owner: ownerId, 'zatca.report.status': st, createdAt: { $gte: since } }))
    + (await CreditNote.countDocuments({ owner: ownerId, 'zatca.report.status': st, createdAt: { $gte: since } }))));
  return {
    profile,
    data: {
      status: device?.status || 'none', env: device?.env || null, onboardedAt: device?.onboardedAt || null,
      certExpiresAt: device?.certExpiresAt || null, lastError: device?.status === 'failed' ? device.lastError : null,
      missing: [...zatcaReadiness(profile), ...phase2Missing(profile)],
      counts: { reported, pending, rejected },
    },
  };
};

// GET /zatca — phase-2 connection status for Receipt Settings.
export const getZatcaStatus = async (req, res) => {
  const ctx = await ctxFor(req, res);
  if (!ctx) return;
  try { res.json({ success: true, data: (await zatcaView(ctx.ownerId)).data }); }
  catch (error) { logger.error('ZATCA status error', { error: error.message }); res.status(500).json({ success: false, message: 'Failed to load ZATCA status.' }); }
};

// POST /zatca/connect { otp, env? } — onboard with the OTP from the Fatoora portal.
const connecting = new Set();
export const connectZatca = async (req, res) => {
  const ctx = await ctxFor(req, res);
  if (!ctx) return;
  if (ctx.staff) return res.status(403).json({ success: false, message: 'Only the owner can connect to ZATCA.' });
  const otp = String(req.body?.otp || '').trim();
  if (!/^\d{6}$/.test(otp)) return res.status(400).json({ success: false, message: 'Enter the 6-digit OTP from the Fatoora portal.' });
  // Trial / demo accounts always use ZATCA's public test system.
  const env = req.isTrial ? 'sandbox' : (['sandbox', 'simulation', 'production'].includes(req.body?.env) ? req.body.env : 'production');
  const key = String(ctx.ownerId);
  if (connecting.has(key)) return res.status(409).json({ success: false, message: 'Already connecting — please wait.' });
  connecting.add(key);
  try {
    const { profile, data } = await zatcaView(ctx.ownerId);
    if (!profile?.zatca?.enabled) return res.status(400).json({ success: false, message: 'Switch on Saudi e-invoicing (ZATCA) and save first.' });
    if (data.missing.length) return res.status(400).json({ success: false, message: `Fill these in and save first: ${data.missing.join(', ')}.` });
    const out = await onboard(ctx.ownerId, profile, { otp, env });
    if (!out.ok) return res.status(400).json({ success: false, message: out.message });
    res.json({ success: true, message: out.message, data: (await zatcaView(ctx.ownerId)).data });
  } catch (error) {
    logger.error('ZATCA connect error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not reach ZATCA. Please try again.' });
  } finally { connecting.delete(key); }
};

// POST /zatca/retry — report anything still pending now; with
// { resubmitRejected: true } (owner, after fixing settings) also re-sign and
// resend documents ZATCA rejected.
export const retryZatca = async (req, res) => {
  const ctx = await ctxFor(req, res);
  if (!ctx) return;
  try {
    if (req.body?.resubmitRejected) {
      if (ctx.staff) return res.status(403).json({ success: false, message: 'Only the owner can resend rejected invoices.' });
      const profile = await BusinessProfile.findOne({ owner: ctx.ownerId }).select('tax zatca headerName').lean();
      await resubmitRejected(ctx.ownerId, profile, { Sale, CreditNote });
    }
    for (const M of [Sale, CreditNote]) {
      const due = await M.find({ owner: ctx.ownerId, 'zatca.report.status': 'PENDING' }).select('_id').sort({ createdAt: 1 }).limit(50).lean();
      for (const d of due) await reportDoc(M, d._id);
    }
    res.json({ success: true, data: (await zatcaView(ctx.ownerId)).data });
  } catch (error) { logger.error('ZATCA retry error', { error: error.message }); res.status(500).json({ success: false, message: 'Retry failed.' }); }
};
