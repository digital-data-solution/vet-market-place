// ─────────────────────────────────────────────────────────────────────────────
// BUSINESS SUITE — inventory + point-of-sale + staff/reps for shops & vets.
//
// Value: (1) live inventory (sales decrement stock, low-stock alerts),
// (2) theft reduction via an immutable StockMovement audit trail (who/when/
// before→after), (3) staff with individual logins (username+password) OR a
// shared-device PIN, each scoped by permissions and attributed on every action.
//
// Tenant isolation: every doc carries `owner` = the business owner's User._id.
// Auth is via businessAuth middleware which sets req.businessOwnerId (the owner
// in both owner-mode and staff-mode) and req.staffActor (the acting staff, or
// null for the owner). Monetized as a one-off-extend add-on + per-seat staff
// billing (Paystack), same pattern as practice.controller.js.
// ─────────────────────────────────────────────────────────────────────────────

import axios from 'axios';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import Batch from '../models/Batch.js';
import StockMovement from '../models/StockMovement.js';
import Sale from '../models/Sale.js';
import StaffMember from '../models/StaffMember.js';
import User from '../models/User.js';
import BusinessProfile from '../models/BusinessProfile.js';
import TreatmentRecord from '../models/TreatmentRecord.js';
import Patient from '../models/Patient.js';
import Client from '../models/Client.js';
import logger from '../lib/logger.js';
import CreditNote from '../models/CreditNote.js';
import PurchaseOrder from '../models/PurchaseOrder.js';
import { zatcaQr, nextInvoiceNo, newInvoiceUuid, zatcaReadiness } from '../lib/zatca.js';
import { DEMO_COUNTRIES, DEMO_ROLES, resetDemoIfStale } from '../lib/demoClinic.js';
import { computeTotals } from '../lib/zatca/phase2.js';
import { activeDevice, issueSigned, reportDoc, specForCreditNote } from '../lib/zatca/device.js';
import { logActivity } from '../lib/activityLogger.js';
import { signStaffToken } from '../lib/staffToken.js';
import { supabaseAdmin } from '../lib/supabase.js';
import { resolveTier, nextTier, PLAN_TIERS, publicTiers, SELF_SERVE_TIERS } from '../config/plans.js';

const PAYSTACK_BASE   = process.env.PAYSTACK_BASE       || 'https://api.paystack.co';
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';

const FREE_PRODUCT_LIMIT   = parseInt(process.env.BUSINESS_FREE_PRODUCT_LIMIT || '15', 10);
const BUSINESS_INCLUDED_SEATS = parseInt(process.env.BUSINESS_INCLUDED_SEATS || '2', 10);   // staff seats bundled with any active add-on
const BUSINESS_PER_SEAT_PRICE = parseInt(process.env.BUSINESS_PER_SEAT_PRICE || '1500', 10); // ₦ per extra seat / 30 days

const BUSINESS_ROLES = ['shop_owner', 'vet', 'kennel_owner'];

export const BUSINESS_PACKAGES = {
  30:  { days: 30,  price: 3500,  label: '1 Month' },
  90:  { days: 90,  price: 9000,  label: '3 Months' },
  365: { days: 365, price: 32000, label: '12 Months' },
};

const PERM_LABEL = {
  sell: 'record sales',
  viewReports: 'view sales & reports',
  manageInventory: 'manage inventory',
  adjustStock: 'adjust stock',
  manageStaff: 'manage staff',
  dispense: 'dispense items',
};

// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL HELPERS
// ─────────────────────────────────────────────────────────────────────────────
function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

function isAddonActive(user) {
  const until = user?.businessAddon?.activeUntil;
  return !!(until && new Date(until) > new Date());
}

// Gate: resolve the owner tenant + acting staff from what businessAuth set.
// Returns { userId (owner), user, staff }. Staff act within a qualifying
// owner's tenant, so only owners are role-gated.
async function requireOwner(req, res) {
  const ownerId = req.businessOwnerId || req.user?._id || req.user?.id;
  if (!ownerId) { res.status(401).json({ success: false, message: 'Not authorized.' }); return null; }
  const user = await User.findById(ownerId).select('role email name businessAddon enterpriseHold plan businessTrialUsedAt');
  if (!user) { res.status(404).json({ success: false, message: 'Business account not found.' }); return null; }
  if (!req.staffActor && !BUSINESS_ROLES.includes(user.role)) {
    res.status(403).json({ success: false, message: 'The Business Suite is available to registered shops, vets and kennels/farms. Complete your business listing first.' });
    return null;
  }
  return { userId: ownerId, user, staff: req.staffActor || null };
}

// Permission gate for staff. Owner (no staff) always passes. Returns true if
// BLOCKED (and has already sent the 403), so callers do `if (blocked(...)) return;`.
function blocked(ctx, res, key) {
  if (ctx.staff && !ctx.staff.permissions?.[key]) {
    res.status(403).json({ success: false, message: `You don't have permission to ${PERM_LABEL[key] || 'do that'}. Ask the owner.` });
    return true;
  }
  return false;
}

// Enterprise hold: block NEW records for a whale who outgrew their plan. Returns
// true if BLOCKED (402 already sent), so callers do `if (heldForWrite(...)) return;`.
function heldForWrite(ctx, res) {
  if (ctx.user?.enterpriseHold?.active) {
    res.status(402).json({ success: false, code: 'ENTERPRISE_REQUIRED',
      message: ctx.user.enterpriseHold.reason || 'Your usage has grown beyond this plan. Please contact us to move to an Enterprise plan and continue.' });
    return true;
  }
  return false;
}

// Who is acting, for attribution on sales/stock movements.
async function actorFor(ctx, req) {
  if (ctx.staff) return { staffId: ctx.staff.id, staffName: ctx.staff.name };
  return resolveActor(ctx.userId, req.body.staffId); // owner mode: optional shared-device PIN staff
}

async function resolveActor(userId, staffId) {
  if (!staffId || !mongoose.isValidObjectId(staffId)) return { staffId: null, staffName: 'Owner' };
  const staff = await StaffMember.findOne({ _id: staffId, owner: userId, isActive: true }).select('name');
  if (!staff) return { staffId: null, staffName: 'Owner' };
  return { staffId: staff._id, staffName: staff.name };
}

function recordMovement(fields) {
  return StockMovement.create(fields);
}

// Deplete `qty` units from a batch-tracked product's active batches in policy
// order — FEFO (earliest expiry first; null-expiry lots last) or FIFO (earliest
// received first). Caller must have already confirmed the product-level total
// covers `qty`. Depleted lots are deactivated. Returns { remaining, touched };
// remaining > 0 signals under-depletion (roll-up/batch drift — logged, not fatal).
const FAR_FUTURE = 8640000000000000; // max representable epoch ms
async function depleteBatches(owner, productId, qty, policy) {
  const batches = await Batch.find({ owner, product: productId, isActive: true, quantity: { $gt: 0 } }).lean();
  batches.sort((a, b) => {
    if (policy === 'FIFO') return new Date(a.createdAt) - new Date(b.createdAt);
    const ea = a.expiryDate ? new Date(a.expiryDate).getTime() : FAR_FUTURE;
    const eb = b.expiryDate ? new Date(b.expiryDate).getTime() : FAR_FUTURE;
    return (ea - eb) || (new Date(a.createdAt) - new Date(b.createdAt)); // tiebreak: oldest received
  });
  let remaining = qty;
  const touched = [];
  for (const b of batches) {
    if (remaining <= 0) break;
    const take = Math.min(b.quantity, remaining);
    const upd = await Batch.findOneAndUpdate(
      { _id: b._id, owner, quantity: { $gte: take } },
      { $inc: { quantity: -take } },
      { new: true },
    );
    if (!upd) continue; // lost a race for this lot — try the next one
    remaining -= take;
    touched.push({ batch: b._id, lotNumber: b.lotNumber, expiryDate: b.expiryDate, taken: take });
    if (upd.quantity <= 0) await Batch.updateOne({ _id: b._id, owner }, { $set: { isActive: false } });
  }
  return { remaining, touched };
}

function seatInfo(user) {
  const seatsPaid = user.businessAddon?.seatsPaid || 0;
  // Staff logins included come from the plan tier (Starter 3, Clinic 8, Hospital 25…),
  // never fewer than the old flat allowance so earlier payers keep what they had.
  const tier = resolveTier(user, isAddonActive(user));
  const tierSeats = Number.isFinite(tier.maxSeats) ? tier.maxSeats : 100000;
  const includedSeats = tier.key === 'free' ? Math.min(tierSeats, BUSINESS_INCLUDED_SEATS) : Math.max(tierSeats, BUSINESS_INCLUDED_SEATS);
  return { includedSeats, seatsPaid, perSeatPrice: BUSINESS_PER_SEAT_PRICE, totalSeats: includedSeats + seatsPaid };
}

// ─────────────────────────────────────────────────────────────────────────────
// STATUS / PRICING / PAYMENT
// ─────────────────────────────────────────────────────────────────────────────
export const getBusinessPricing = async (_req, res) => {
  res.json({
    success: true,
    data: {
      currency: 'NGN',
      freeProductLimit: FREE_PRODUCT_LIMIT,
      includedSeats: BUSINESS_INCLUDED_SEATS,
      perSeatPrice: BUSINESS_PER_SEAT_PRICE,
      packages: Object.values(BUSINESS_PACKAGES),
      tiers: publicTiers(),
      benefits: [
        `Free up to ${FREE_PRODUCT_LIMIT} products — track stock and record sales`,
        `Plans grow with your clinic: Starter ₦${PLAN_TIERS.starter.priceNGN.toLocaleString()}/month, Clinic ₦${PLAN_TIERS.clinic.priceNGN.toLocaleString()}/month, Hospital ₦${PLAN_TIERS.hospital.priceNGN.toLocaleString()}/month`,
        'Pay yearly and get about 3 months free',
        `Each staff login has their own username & password — every action tracked to them`,
        `Add more staff/vets any time at ₦${BUSINESS_PER_SEAT_PRICE.toLocaleString()} per seat / 30 days`,
        'Theft-proof audit trail — see who moved every unit, and when',
        'Low-stock alerts, daily sales & profit reports, customer records',
        'Running a large clinic or hospital? Contact us for the Hospital or Enterprise plan',
      ],
    },
  });
};

export const getBusinessStatus = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  try {
    const active = isAddonActive(ctx.user);
    const until = ctx.user.businessAddon?.activeUntil;
    const seats = seatInfo(ctx.user);
    const tier = resolveTier(ctx.user, active);

    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    const [productCount, lowStockCount, staffCount, todaySales, todayCredits] = await Promise.all([
      Product.countDocuments({ owner: ctx.userId, isActive: true }),
      Product.countDocuments({ owner: ctx.userId, isActive: true, $expr: { $lte: ['$quantity', '$lowStockThreshold'] } }),
      StaffMember.countDocuments({ owner: ctx.userId, isActive: true }),
      Sale.aggregate([
        { $match: { owner: new mongoose.Types.ObjectId(ctx.userId), createdAt: { $gte: startOfDay } } },
        { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$total' } } },
      ]),
      CreditNote.aggregate([
        { $match: { owner: new mongoose.Types.ObjectId(ctx.userId), createdAt: { $gte: startOfDay } } },
        { $group: { _id: null, total: { $sum: '$total' } } },
      ]),
    ]);

    res.json({
      success: true,
      data: {
        productCount,
        freeProductLimit: FREE_PRODUCT_LIMIT,
        planTier: tier.key,
        planLabel: tier.label,
        maxProducts: tier.maxProducts === Infinity ? null : tier.maxProducts,
        atLimit: productCount >= tier.maxProducts,
        lowStockCount,
        staffCount,
        includedSeats: seats.includedSeats,
        seatsPaid: seats.seatsPaid,
        perSeatPrice: seats.perSeatPrice,
        canAddStaff: active && staffCount < seats.totalSeats,
        addonActive: active,
        activeUntil: active ? until : null,
        daysRemaining: active ? Math.ceil((new Date(until) - new Date()) / (1000 * 60 * 60 * 24)) : 0,
        today: { count: todaySales[0]?.count || 0, total: (todaySales[0]?.total || 0) - (todayCredits[0]?.total || 0) },
        isStaff: !!ctx.staff,
        permissions: ctx.staff?.permissions || null,
        // One-tap 30-day trial for existing accounts that never had the Suite.
        canStartTrial: canSelfTrial(ctx),
        onSelfTrial: !!ctx.user.businessTrialUsedAt && active && !isRealPayment(ctx.user.businessAddon?.lastPaymentReference),
      },
    });
  } catch (error) {
    logger.error('Get business status error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load status.' });
  }
};

async function initPaystack(email, amount, metadata, res) {
  if (!PAYSTACK_SECRET) { res.status(500).json({ success: false, message: 'Payment system not configured.' }); return null; }
  if (!email) { res.status(400).json({ success: false, message: 'Account email required to pay.' }); return null; }
  const initRes = await axios.post(
    `${PAYSTACK_BASE}/transaction/initialize`,
    { email, amount: amount * 100, currency: 'NGN', metadata, callback_url: process.env.PAYSTACK_CALLBACK_URL,
      channels: ['card', 'bank', 'ussd', 'qr', 'mobile_money', 'bank_transfer'] },
    { headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, 'Content-Type': 'application/json' } },
  );
  const { data } = initRes;
  if (!data?.status || !data?.data) { res.status(500).json({ success: false, message: 'Payment initialization failed.' }); return null; }
  return data.data;
}

export const createBusinessPayment = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (ctx.staff) return res.status(403).json({ success: false, message: 'Only the owner can purchase the Business Suite.' });
  if (req.body.tier) {
    const tierKey = String(req.body.tier);
    const period = req.body.period === 'year' ? 'year' : 'month';
    if (!SELF_SERVE_TIERS.includes(tierKey)) return res.status(400).json({ success: false, message: 'Choose Starter, Clinic or Hospital. For Enterprise, please contact us.' });
    const t = PLAN_TIERS[tierKey];
    const current = resolveTier(ctx.user, isAddonActive(ctx.user));
    const currentPaid = ctx.user.plan?.tier && ctx.user.plan.activeUntil && new Date(ctx.user.plan.activeUntil) > new Date();
    if (currentPaid && current.order > t.order) {
      return res.status(400).json({ success: false, message: `You are on the ${current.label} plan until ${new Date(ctx.user.plan.activeUntil).toDateString()}. You can move to a smaller plan after it ends.` });
    }
    const amount = period === 'year' ? t.priceNGNYear : t.priceNGN;
    const days = period === 'year' ? 365 : 30;
    try {
      const data = await initPaystack(ctx.user.email, amount,
        { type: 'business_plan', userId: ctx.userId.toString(), tier: tierKey, days }, res);
      if (!data) return;
      logActivity(ctx.userId, ctx.user.role, 'business.plan_initiated', { tier: tierKey, days, amount }, req);
      return res.status(201).json({ success: true, message: 'Payment initialized.',
        data: { authorization_url: data.authorization_url, reference: data.reference, amount, days, tier: tierKey } });
    } catch (error) {
      logger.error('Create plan payment error', { error: error.message });
      return res.status(500).json({ success: false, message: 'Failed to start payment.' });
    }
  }
  const days = parseInt(req.body.days, 10);
  const pkg = BUSINESS_PACKAGES[days];
  if (!pkg) return res.status(400).json({ success: false, message: 'Invalid package. Choose 30, 90 or 365 days.' });

  try {
    const data = await initPaystack(ctx.user.email, pkg.price,
      { type: 'business_addon', userId: ctx.userId.toString(), days: pkg.days }, res);
    if (!data) return;
    logActivity(ctx.userId, ctx.user.role, 'business.initiated', { days: pkg.days, amount: pkg.price }, req);
    res.status(201).json({ success: true, message: 'Business Suite payment initialized.',
      data: { authorization_url: data.authorization_url, reference: data.reference, amount: pkg.price, days: pkg.days } });
  } catch (error) {
    logger.error('Create business payment error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to start payment.' });
  }
};

// Per-seat purchase — extends seatsPaid so the owner can add more staff logins.
export const createSeatPayment = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (ctx.staff) return res.status(403).json({ success: false, message: 'Only the owner can buy staff seats.' });
  const seats = parseInt(req.body.seats, 10);
  const days = parseInt(req.body.days, 10) || 30;
  if (!seats || seats < 1 || seats > 50) return res.status(400).json({ success: false, message: 'Choose between 1 and 50 seats.' });

  try {
    const amount = BUSINESS_PER_SEAT_PRICE * seats;
    const data = await initPaystack(ctx.user.email, amount,
      { type: 'business_seats', userId: ctx.userId.toString(), seats, days }, res);
    if (!data) return;
    logActivity(ctx.userId, ctx.user.role, 'business.seats_initiated', { seats, amount }, req);
    res.status(201).json({ success: true, message: 'Seat payment initialized.',
      data: { authorization_url: data.authorization_url, reference: data.reference, amount, seats } });
  } catch (error) {
    logger.error('Create seat payment error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to start seat payment.' });
  }
};

export async function activateBusinessAddon(metadata, reference) {
  const { userId, days } = metadata;
  const addonDays = BUSINESS_PACKAGES[days]?.days ?? parseInt(days, 10);
  if (!userId || !addonDays) throw new Error('business_addon metadata incomplete');

  const user = await User.findById(userId);
  if (!user) throw new Error('Business addon target not found');
  if (user.businessAddon?.lastPaymentReference === reference) {
    logger.info('Business addon already applied for reference — skipping', { userId, reference });
    return { activeUntil: user.businessAddon.activeUntil, days: addonDays };
  }

  const now  = new Date();
  const base = user.businessAddon?.activeUntil && user.businessAddon.activeUntil > now ? user.businessAddon.activeUntil : now;
  const activeUntil = new Date(base.getTime() + addonDays * 24 * 60 * 60 * 1000);

  user.businessAddon.activeUntil = activeUntil;
  user.businessAddon.lastPaymentReference = reference;
  await user.save();

  logger.info('Business addon activated', { userId, days: addonDays, activeUntil, reference });
  logActivity(userId, user.role, 'business.activated', { days: addonDays, activeUntil, reference });
  return { activeUntil, days: addonDays };
}

// Idempotent per reference — puts the clinic on a plan tier for 30 or 365 days.
// Same tier: time is added on. Bigger tier: starts now (an upgrade). The add-on
// date moves with it so every Business Suite feature stays unlocked.
export async function activateBusinessPlan(metadata, reference) {
  const { userId, tier } = metadata;
  const days = parseInt(metadata.days, 10);
  if (!userId || !PLAN_TIERS[tier] || !days) throw new Error('business_plan metadata incomplete');
  const user = await User.findById(userId);
  if (!user) throw new Error('Business plan target not found');
  if (user.plan?.lastPaymentReference === reference) {
    logger.info('Business plan already applied for reference — skipping', { userId, reference });
    return { tier: user.plan.tier, activeUntil: user.plan.activeUntil };
  }
  const now = new Date();
  const sameActive = user.plan?.tier === tier && user.plan.activeUntil && user.plan.activeUntil > now;
  const base = sameActive ? user.plan.activeUntil : now;
  const activeUntil = new Date(base.getTime() + days * 86400000);
  const addonUntil = user.businessAddon?.activeUntil && user.businessAddon.activeUntil > activeUntil ? user.businessAddon.activeUntil : activeUntil;
  await User.updateOne({ _id: user._id }, { $set: {
    'plan.tier': tier, 'plan.activeUntil': activeUntil, 'plan.lastPaymentReference': reference,
    'businessAddon.activeUntil': addonUntil, 'businessAddon.lastPaymentReference': reference,
  } });
  logger.info('Business plan activated', { userId, tier, days, activeUntil, reference });
  logActivity(userId, user.role, 'business.plan', { tier, days, activeUntil, reference });
  return { tier, activeUntil, days };
}

// Idempotent per reference — adds paid staff seats.
export async function activateBusinessSeats(metadata, reference) {
  const { userId, seats } = metadata;
  const n = parseInt(seats, 10);
  if (!userId || !n) throw new Error('business_seats metadata incomplete');

  const user = await User.findById(userId);
  if (!user) throw new Error('Business seats target not found');
  if (user.businessAddon?.seatRefs?.includes(reference)) {
    logger.info('Business seats already applied for reference — skipping', { userId, reference });
    return { seatsPaid: user.businessAddon.seatsPaid, added: 0 };
  }

  user.businessAddon.seatsPaid = (user.businessAddon.seatsPaid || 0) + n;
  user.businessAddon.seatRefs = [...(user.businessAddon.seatRefs || []), reference];
  await user.save();

  logger.info('Business seats activated', { userId, seats: n, reference });
  logActivity(userId, user.role, 'business.seats', { seats: n, pricePer: BUSINESS_PER_SEAT_PRICE, reference });
  return { seatsPaid: user.businessAddon.seatsPaid, added: n };
}

// ─────────────────────────────────────────────────────────────────────────────
// PRODUCTS
// ─────────────────────────────────────────────────────────────────────────────
export const listProducts = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  try {
    const filter = { owner: ctx.userId, isActive: true };
    const q = (req.query.q || '').trim();
    if (q) filter.$text = { $search: q };
    if (req.query.lowStock === 'true') filter.$expr = { $lte: ['$quantity', '$lowStockThreshold'] };
    const products = await Product.find(filter).sort({ name: 1 }).limit(1000).lean();
    res.json({ success: true, data: products });
  } catch (error) {
    logger.error('List products error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load products.' });
  }
};

export const createProduct = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageInventory')) return;
  if (heldForWrite(ctx, res)) return;
  const { name, sellPrice } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Product name is required.' });
  if (sellPrice === undefined || sellPrice === null || isNaN(Number(sellPrice)) || Number(sellPrice) < 0) {
    return res.status(400).json({ success: false, message: 'A valid selling price is required.' });
  }
  try {
    // Tier-based product cap (scales small shop → hospital pharmacy). Legacy
    // add-on holders map to the Clinic tier for backward compatibility.
    {
      const tier = resolveTier(ctx.user, isAddonActive(ctx.user));
      const count = await Product.countDocuments({ owner: ctx.userId, isActive: true });
      if (count >= tier.maxProducts) {
        const nt = nextTier(tier.key);
        return res.status(402).json({ success: false, code: 'UPGRADE_REQUIRED', tier: tier.key, nextTier: nt.key,
          message: `Your ${tier.label} plan allows ${tier.maxProducts} products. Upgrade to ${nt.label} to add more — contact us to upgrade.` });
      }
    }
    const startQty = Math.max(0, parseInt(req.body.quantity, 10) || 0);
    const product = await Product.create({
      owner: ctx.userId, quantity: startQty,
      ...pick(req.body, ['name', 'sku', 'barcode', 'category', 'unit', 'photo', 'costPrice', 'sellPrice', 'lowStockThreshold', 'trackBatches', 'stockPolicy', 'nafdacNo', 'supplier', 'isControlled', 'reorderQty']),
    });
    if (startQty > 0) {
      const actor = await actorFor(ctx, req);
      // Opening stock as a first batch (lot/expiry optional) when the product is tracked.
      if (product.trackBatches) {
        await Batch.create({ owner: ctx.userId, product: product._id, productName: product.name,
          lotNumber: (req.body.lotNumber || '').trim() || null,
          expiryDate: req.body.expiryDate ? new Date(req.body.expiryDate) : null,
          quantity: startQty, received: startQty, costPrice: product.costPrice || 0 });
      }
      await recordMovement({ owner: ctx.userId, product: product._id, productName: product.name,
        type: 'initial', quantityChange: startQty, quantityBefore: 0, quantityAfter: startQty,
        unitCost: product.costPrice || null,
        reason: product.trackBatches && req.body.lotNumber ? `Lot ${req.body.lotNumber}` : null,
        staff: actor.staffId, staffName: actor.staffName });
    }
    res.status(201).json({ success: true, data: product });
  } catch (error) {
    logger.error('Create product error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to create product.' });
  }
};

export const getProduct = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  try {
    const product = await Product.findOne({ _id: req.params.id, owner: ctx.userId }).lean();
    if (!product) return res.status(404).json({ success: false, message: 'Product not found.' });
    const movements = await StockMovement.find({ product: product._id, owner: ctx.userId }).sort({ createdAt: -1 }).limit(100).lean();
    let batches = [];
    if (product.trackBatches) {
      const rows = await Batch.find({ owner: ctx.userId, product: product._id, isActive: true, quantity: { $gt: 0 } }).lean();
      const now = Date.now();
      batches = rows
        .map((b) => ({ ...b, expired: !!b.expiryDate && new Date(b.expiryDate).getTime() < now }))
        .sort((a, b) => { // FEFO display order (matches consumption for the common case)
          const ea = a.expiryDate ? new Date(a.expiryDate).getTime() : FAR_FUTURE;
          const eb = b.expiryDate ? new Date(b.expiryDate).getTime() : FAR_FUTURE;
          return (ea - eb) || (new Date(a.createdAt) - new Date(b.createdAt));
        });
    }
    res.json({ success: true, data: { ...product, movements, batches } });
  } catch (error) {
    logger.error('Get product error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load product.' });
  }
};

export const updateProduct = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageInventory')) return;
  try {
    const product = await Product.findOneAndUpdate(
      { _id: req.params.id, owner: ctx.userId },
      { $set: pick(req.body, ['name', 'sku', 'barcode', 'category', 'unit', 'photo', 'costPrice', 'sellPrice', 'lowStockThreshold', 'trackBatches', 'stockPolicy', 'nafdacNo', 'supplier', 'isControlled', 'reorderQty', 'isActive']) },
      { new: true },
    );
    if (!product) return res.status(404).json({ success: false, message: 'Product not found.' });
    res.json({ success: true, data: product });
  } catch (error) {
    logger.error('Update product error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to update product.' });
  }
};

export const deleteProduct = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageInventory')) return;
  try {
    const product = await Product.findOneAndUpdate({ _id: req.params.id, owner: ctx.userId }, { $set: { isActive: false } }, { new: true });
    if (!product) return res.status(404).json({ success: false, message: 'Product not found.' });
    res.json({ success: true, message: 'Product archived.' });
  } catch (error) {
    logger.error('Delete product error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to archive product.' });
  }
};

export const restockProduct = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageInventory')) return;
  const qty = parseInt(req.body.quantity, 10);
  if (!qty || qty <= 0) return res.status(400).json({ success: false, message: 'Enter a quantity greater than zero.' });
  try {
    const before = await Product.findOne({ _id: req.params.id, owner: ctx.userId });
    if (!before) return res.status(404).json({ success: false, message: 'Product not found.' });
    const unitCost = req.body.unitCost !== undefined ? Number(req.body.unitCost) : before.costPrice;
    const set = {};
    if (req.body.unitCost !== undefined && !isNaN(unitCost)) set.costPrice = unitCost;
    const updated = await Product.findOneAndUpdate(
      { _id: before._id, owner: ctx.userId },
      { $inc: { quantity: qty }, ...(Object.keys(set).length ? { $set: set } : {}) },
      { new: true },
    );
    // Tracked products: each restock is a new dated lot (feeds FEFO/FIFO + expiry alerts).
    let lotNote = null;
    if (before.trackBatches) {
      const lotNumber = (req.body.lotNumber || '').trim() || null;
      await Batch.create({ owner: ctx.userId, product: before._id, productName: before.name,
        lotNumber, expiryDate: req.body.expiryDate ? new Date(req.body.expiryDate) : null,
        quantity: qty, received: qty, costPrice: !isNaN(unitCost) ? unitCost : (before.costPrice || 0) });
      if (lotNumber) lotNote = `Lot ${lotNumber}`;
    }
    const actor = await actorFor(ctx, req);
    await recordMovement({ owner: ctx.userId, product: updated._id, productName: updated.name,
      type: 'restock', quantityChange: qty, quantityBefore: updated.quantity - qty, quantityAfter: updated.quantity,
      unitCost: !isNaN(unitCost) ? unitCost : null, reason: req.body.reason || lotNote || null, staff: actor.staffId, staffName: actor.staffName });
    res.json({ success: true, data: updated });
  } catch (error) {
    logger.error('Restock product error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to add stock.' });
  }
};

export const adjustProduct = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'adjustStock')) return;
  const newQty = parseInt(req.body.newQuantity, 10);
  const reason = (req.body.reason || '').trim();
  if (isNaN(newQty) || newQty < 0) return res.status(400).json({ success: false, message: 'Enter the new count (zero or more).' });
  if (!reason) return res.status(400).json({ success: false, message: 'A reason is required for a stock adjustment.' });
  try {
    const product = await Product.findOne({ _id: req.params.id, owner: ctx.userId });
    if (!product) return res.status(404).json({ success: false, message: 'Product not found.' });
    const before = product.quantity;
    const change = newQty - before;
    if (change === 0) return res.json({ success: true, data: product, message: 'No change.' });
    product.quantity = newQty;
    await product.save();
    const actor = await actorFor(ctx, req);
    await recordMovement({ owner: ctx.userId, product: product._id, productName: product.name,
      type: req.body.type === 'damage' ? 'damage' : 'adjustment',
      quantityChange: change, quantityBefore: before, quantityAfter: newQty,
      reason, staff: actor.staffId, staffName: actor.staffName });
    res.json({ success: true, data: product });
  } catch (error) {
    logger.error('Adjust product error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to adjust stock.' });
  }
};

export const listProductMovements = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  try {
    const movements = await StockMovement.find({ product: req.params.id, owner: ctx.userId }).sort({ createdAt: -1 }).limit(500).lean();
    res.json({ success: true, data: movements });
  } catch (error) {
    logger.error('List product movements error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load history.' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// BATCHES / EXPIRY (FEFO)
// ─────────────────────────────────────────────────────────────────────────────
// Expiring & expired stock across the whole business, soonest first. `days`
// query (default 60) sets the "expiring soon" horizon.
export const listExpiring = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 60));
    const horizon = new Date(Date.now() + days * 86400000);
    const rows = await Batch.find({
      owner: ctx.userId, isActive: true, quantity: { $gt: 0 },
      expiryDate: { $ne: null, $lte: horizon },
    }).sort({ expiryDate: 1 }).limit(500).lean();
    const now = Date.now();
    const data = rows.map((b) => ({ ...b, expired: new Date(b.expiryDate).getTime() < now }));
    res.json({ success: true, data, horizonDays: days });
  } catch (error) {
    logger.error('List expiring error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load expiring stock.' });
  }
};

// Write off a whole batch (expired / damaged): zeroes the lot, drops the product
// roll-up, and records a 'damage' movement so it stays in the audit trail.
export const writeOffBatch = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'adjustStock')) return;
  try {
    const batch = await Batch.findOne({ _id: req.params.batchId, owner: ctx.userId });
    if (!batch || !batch.isActive || batch.quantity <= 0) {
      return res.status(404).json({ success: false, message: 'Batch not found or already cleared.' });
    }
    const qty = batch.quantity;
    batch.quantity = 0; batch.isActive = false;
    await batch.save();
    const updated = await Product.findOneAndUpdate(
      { _id: batch.product, owner: ctx.userId },
      { $inc: { quantity: -qty } }, { new: true },
    );
    const after = updated?.quantity ?? 0;
    const actor = await actorFor(ctx, req);
    await recordMovement({ owner: ctx.userId, product: batch.product, productName: batch.productName,
      type: 'damage', quantityChange: -qty, quantityBefore: after + qty, quantityAfter: after,
      reason: (req.body.reason || '').trim() || `Wrote off lot ${batch.lotNumber || '(no lot no.)'}`,
      staff: actor.staffId, staffName: actor.staffName });
    res.json({ success: true, data: updated });
  } catch (error) {
    logger.error('Write-off batch error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to write off batch.' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// AUDIT LOG
// ─────────────────────────────────────────────────────────────────────────────
export const listMovements = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'viewReports')) return;
  try {
    const filter = { owner: ctx.userId };
    if (req.query.type) filter.type = req.query.type;
    if (req.query.staffId && mongoose.isValidObjectId(req.query.staffId)) filter.staff = req.query.staffId;
    if (req.query.from || req.query.to) {
      filter.createdAt = {};
      if (req.query.from) filter.createdAt.$gte = new Date(req.query.from);
      if (req.query.to)   filter.createdAt.$lte = new Date(req.query.to);
    }
    const movements = await StockMovement.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    res.json({ success: true, data: movements });
  } catch (error) {
    logger.error('List movements error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load audit log.' });
  }
};

// GET /controlled-register?productId=&from=&to= — controlled-drug register:
// every movement of controlled products, oldest first, with a running balance,
// who did it and (for sales) which patient it was dispensed to.
export const getControlledRegister = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'viewReports')) return;
  try {
    const pf = { owner: ctx.userId, isControlled: true };
    if (req.query.productId && mongoose.isValidObjectId(req.query.productId)) pf._id = req.query.productId;
    const products = await Product.find(pf).select('name unit quantity nafdacNo').lean();
    if (!products.length) return res.json({ success: true, data: [] });
    const mf = { owner: ctx.userId, product: { $in: products.map((p) => p._id) } };
    if (req.query.from || req.query.to) {
      mf.createdAt = {};
      if (req.query.from) mf.createdAt.$gte = new Date(req.query.from);
      if (req.query.to)   mf.createdAt.$lte = new Date(req.query.to);
    }
    const moves = await StockMovement.find(mf).sort({ createdAt: 1 }).limit(5000).lean();
    const saleIds = moves.filter((m) => m.sale).map((m) => m.sale);
    const sales = saleIds.length ? await Sale.find({ _id: { $in: saleIds } }).select('patient customerName').populate('patient', 'name species').lean() : [];
    const saleById = new Map(sales.map((s) => [String(s._id), s]));
    const upIds = moves.filter((m) => m.patient).map((m) => m.patient);
    const ups = upIds.length ? await Patient.find({ _id: { $in: upIds }, vet: ctx.userId }).select('name species').lean() : [];
    const usePatients = new Map(ups.map((x) => [String(x._id), `${x.name}${x.species ? ` (${x.species})` : ''}`]));
    const data = products.map((p) => ({
      product: p,
      entries: moves.filter((m) => String(m.product) === String(p._id)).map((m) => {
        const s = m.sale ? saleById.get(String(m.sale)) : null;
        return {
          at: m.createdAt, type: m.type, change: m.quantityChange, balance: m.quantityAfter, by: m.staffName,
          reason: m.reason || null,
          patient: s?.patient ? `${s.patient.name}${s.patient.species ? ` (${s.patient.species})` : ''}`
            : (m.patient && usePatients.get(String(m.patient))) || null,
          client: s?.customerName || null,
        };
      }),
    }));
    res.json({ success: true, data });
  } catch (error) {
    logger.error('Controlled register error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load the controlled-drug register.' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// SALES / POINT OF SALE
// ─────────────────────────────────────────────────────────────────────────────
// Services (consultation, procedures…) have no stock. Returns { lines, total } or { error }.
export function cleanServiceLines(raw) {
  if (!Array.isArray(raw)) return { lines: [], total: 0 };
  const lines = []; let total = 0;
  for (const r of raw.slice(0, 50)) {
    const name = String(r?.name || '').trim().slice(0, 140);
    if (!name) continue;
    const quantity = parseInt(r.quantity ?? 1, 10);
    const unitPrice = Number(r.unitPrice);
    if (!quantity || quantity < 1) return { error: `Enter a valid quantity for ${name}.` };
    if (!Number.isFinite(unitPrice) || unitPrice < 0) return { error: `Enter a valid price for ${name}.` };
    const lineTotal = Math.round(unitPrice * quantity * 100) / 100;
    total += lineTotal;
    lines.push({ name, quantity, unitPrice, lineTotal });
  }
  return { lines, total: Math.round(total * 100) / 100 };
}

// Optional links to the clinical record; each must belong to this owner.
async function resolveClinicalLinks(ownerId, body) {
  const out = { patient: null, client: null, treatment: null };
  if (body.treatmentId) {
    if (!mongoose.isValidObjectId(body.treatmentId)) return { error: 'Visit not found.' };
    const t = await TreatmentRecord.findOne({ _id: body.treatmentId, vet: ownerId }).select('patient client').lean();
    if (!t) return { error: 'Visit not found.' };
    out.treatment = t._id; out.patient = t.patient; out.client = t.client || null;
  }
  if (body.patientId && !out.patient) {
    if (!mongoose.isValidObjectId(body.patientId)) return { error: 'Patient not found.' };
    const p = await Patient.findOne({ _id: body.patientId, vet: ownerId }).select('client').lean();
    if (!p) return { error: 'Patient not found.' };
    out.patient = p._id; out.client = p.client;
  }
  if (out.client) {
    const c = await Client.findOne({ _id: out.client, vet: ownerId }).select('name phone').lean();
    if (c) { out.clientName = c.name; out.clientPhone = c.phone; }
  }
  return out;
}

// POST /sales/:id/payments { amount, method, note } — record a part payment.
export const addSalePayment = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'sell')) return;
  try {
    const amount = Math.round((Number(req.body.amount) || 0) * 100) / 100;
    if (amount <= 0) return res.status(400).json({ success: false, message: 'Enter the amount received.' });
    const method = ['cash', 'transfer', 'card', 'wallet'].includes(req.body.method) ? req.body.method : 'cash';
    const sale = await Sale.findOne({ _id: req.params.id, owner: ctx.userId });
    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found.' });
    const balance = Math.round((sale.total - (sale.amountPaid || 0)) * 100) / 100;
    if (balance <= 0) return res.status(400).json({ success: false, message: 'This bill is already fully paid.' });
    if (amount > balance) return res.status(400).json({ success: false, message: `The balance is only ${balance}.` });
    const actor = await actorFor(ctx, req);
    // Bills paid before part-payments existed have no payments list — seed it.
    if (!sale.payments?.length && sale.amountPaid > 0) {
      sale.payments = [{ amount: sale.amountPaid, method: sale.paymentMethod, at: sale.createdAt, staffName: sale.staffName }];
    }
    sale.payments.push({ amount, method, staffName: actor.staffName, note: req.body.note ? String(req.body.note).slice(0, 200) : null });
    sale.amountPaid = Math.round((sale.amountPaid + amount) * 100) / 100;
    await sale.save();
    logActivity(ctx.userId, ctx.user.role, 'business.payment', { sale: String(sale._id), amount, staff: actor.staffName });
    res.json({ success: true, data: sale });
  } catch (error) {
    logger.error('Add sale payment error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to record payment.' });
  }
};

export const createSale = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'sell')) return;
  if (heldForWrite(ctx, res)) return;
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  const services = cleanServiceLines(req.body.services);
  if (services.error) return res.status(400).json({ success: false, message: services.error });
  if (!items.length && !services.lines.length) return res.status(400).json({ success: false, message: 'Add at least one item to the sale.' });

  const decremented = [];
  try {
    const ids = items.map((i) => i.productId).filter((id) => mongoose.isValidObjectId(id));
    const products = await Product.find({ _id: { $in: ids }, owner: ctx.userId, isActive: true });
    const byId = new Map(products.map((p) => [p._id.toString(), p]));

    const links = await resolveClinicalLinks(ctx.userId, req.body);
    if (links.error) return res.status(404).json({ success: false, message: links.error });

    const lineItems = [];
    let subtotal = services.total, costTotal = 0;
    for (const raw of items) {
      const p = byId.get(String(raw.productId));
      const qty = parseInt(raw.quantity, 10);
      if (!p) return res.status(404).json({ success: false, message: 'One of the items is no longer available.' });
      if (!qty || qty <= 0) return res.status(400).json({ success: false, message: `Enter a valid quantity for ${p.name}.` });
      const unitPrice = raw.unitPrice !== undefined ? Number(raw.unitPrice) : p.sellPrice;
      const lineTotal = unitPrice * qty;
      subtotal += lineTotal;
      costTotal += (p.costPrice || 0) * qty;
      lineItems.push({ product: p._id, productName: p.name, quantity: qty, unitPrice, unitCost: p.costPrice || 0, lineTotal });
    }

    const discount = Math.max(0, Number(req.body.discount) || 0);
    const base = Math.max(0, subtotal - discount); // net taxable amount

    // Apply the business's own tax settings (self-service, per BusinessProfile).
    // Exclusive → tax adds on top; inclusive → tax already inside `base`.
    const profile = await BusinessProfile.findOne({ owner: ctx.userId }).select('tax zatca headerName').lean();
    // Saudi ZATCA: refuse to issue a non-compliant tax invoice once switched on.
    const zatcaOn = !!profile?.zatca?.enabled;
    if (zatcaOn) {
      const missing = zatcaReadiness(profile);
      if (missing.length) return res.status(400).json({ success: false, code: 'ZATCA_NOT_READY', message: `Saudi e-invoicing is on but these are missing in Receipt Settings: ${missing.join(', ')}.` });
    }
    const tx = profile?.tax || {};
    const rate = tx.enabled && Number(tx.rate) > 0 ? Number(tx.rate) : 0;
    let taxAmount = 0;
    if (rate > 0) {
      taxAmount = tx.inclusive
        ? base - base / (1 + rate / 100)   // extract embedded tax
        : base * (rate / 100);             // add tax on top
      taxAmount = Math.round(taxAmount * 100) / 100;
    }
    let total = rate > 0 && !tx.inclusive ? base + taxAmount : base;
    // Phase 2: the signed XML is the legal invoice, so the receipt uses its
    // exact (halala-rounded) totals.
    const device = zatcaOn ? await activeDevice(ctx.userId) : null;
    const zLines = [
      ...services.lines.map((x) => ({ name: x.name, quantity: x.quantity, unitPrice: x.unitPrice })),
      ...lineItems.map((x) => ({ name: x.productName, quantity: x.quantity, unitPrice: x.unitPrice })),
    ];
    if (device) {
      const zt = computeTotals(zLines, discount, !!tx.inclusive);
      taxAmount = zt.vat; total = zt.payable;
    }
    const taxSnapshot = { name: rate > 0 ? (tx.name || 'Tax') : null, rate, amount: taxAmount, inclusive: !!tx.inclusive };
    const actor = await actorFor(ctx, req);

    for (const li of lineItems) {
      const p = byId.get(String(li.product));
      const ok = await Product.findOneAndUpdate(
        { _id: li.product, owner: ctx.userId, quantity: { $gte: li.quantity } },
        { $inc: { quantity: -li.quantity } },
        { new: true },
      );
      if (!ok) {
        for (const done of decremented) await Product.updateOne({ _id: done.product, owner: ctx.userId }, { $inc: { quantity: done.quantity } });
        return res.status(409).json({ success: false, message: `Not enough stock for ${li.productName}.`, code: 'INSUFFICIENT_STOCK' });
      }
      decremented.push({ product: li.product, quantity: li.quantity, after: ok.quantity, trackBatches: p.trackBatches, policy: p.stockPolicy });
    }

    const method = req.body.paymentMethod || 'cash';
    // "Credit / Pay later" with no amount given means nothing was paid yet.
    const paidNow = req.body.amountPaid !== undefined
      ? Math.max(0, Math.min(Number(req.body.amountPaid) || 0, total))
      : (method === 'credit' ? 0 : total);
    let zatcaFields = {};
    const issuedAt = new Date();
    if (zatcaOn) {
      zatcaFields = {
        invoiceNo: await nextInvoiceNo(ctx.userId), invoiceUuid: newInvoiceUuid(),
        zatca: { issuedAt, qr: zatcaQr({ sellerName: profile.zatca.sellerNameAr || profile.headerName, vatNumber: profile.tax.number, timestamp: issuedAt, total, vatAmount: taxAmount }) },
      };
    }
    const saleDoc = {
      ...zatcaFields,
      owner: ctx.userId, items: lineItems, subtotal, discount, tax: taxSnapshot, total, costTotal,
      serviceItems: services.lines.length ? services.lines : undefined,
      patient: links.patient, client: links.client, treatment: links.treatment,
      amountPaid: paidNow,
      payments: paidNow > 0 ? [{ amount: paidNow, method, staffName: actor.staffName }] : undefined,
      paymentMethod: method,
      customerName: req.body.customerName || links.clientName || null, customerPhone: req.body.customerPhone || links.clientPhone || null,
      staff: actor.staffId, staffName: actor.staffName, note: req.body.note || null,
    };
    const PAY = { cash: 'cash', transfer: 'transfer', card: 'card', pos: 'card', credit: 'credit' };
    const sale = device
      ? await issueSigned(device, profile, {
        kind: 'invoice', number: String(saleDoc.invoiceNo), uuid: saleDoc.invoiceUuid, issuedAt, lines: zLines, discount, inclusive: !!tx.inclusive, paymentMethod: PAY[method] || 'cash',
      }, (sg) => Sale.create({ ...saleDoc, zatca: { issuedAt, qr: sg.qr, icv: sg.icv, hash: sg.hash, xml: sg.xml, report: { status: 'PENDING', attempts: 0 } } }))
      : await Sale.create(saleDoc);
    if (device) reportDoc(Sale, sale._id).catch((e) => logger.warn('ZATCA report later', { error: e.message }));

    const movements = [];
    for (const li of lineItems) {
      const d = decremented.find((x) => x.product.equals(li.product));
      let lotNote = null;
      if (d.trackBatches) {
        // Consume this product's oldest/earliest-expiring lots (FEFO/FIFO).
        const { remaining, touched } = await depleteBatches(ctx.userId, li.product, li.quantity, d.policy);
        if (touched.length) lotNote = touched.map((t) => `${t.lotNumber || 'lot'}×${t.taken}`).join(', ');
        if (remaining > 0) logger.warn('Batch under-depletion on sale', { product: String(li.product), remaining });
      }
      movements.push({ owner: ctx.userId, product: li.product, productName: li.productName,
        type: 'sale', quantityChange: -li.quantity, quantityBefore: d.after + li.quantity, quantityAfter: d.after,
        unitPrice: li.unitPrice, reason: lotNote, staff: actor.staffId, staffName: actor.staffName, sale: sale._id });
    }
    await StockMovement.insertMany(movements);

    logActivity(ctx.userId, ctx.user.role, 'business.sale', { total, items: lineItems.length, staff: actor.staffName });
    res.status(201).json({ success: true, data: sale });
  } catch (error) {
    for (const done of decremented) await Product.updateOne({ _id: done.product, owner: ctx.userId }, { $inc: { quantity: done.quantity } }).catch(() => {});
    logger.error('Create sale error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to record sale.' });
  }
};

// POST /sales/:id/credit-note { reason, refund? } — reverse a whole invoice.
// Issued invoices are never edited or deleted; a credit note cancels one
// (ZATCA requires this in Saudi Arabia; it is good bookkeeping everywhere).
// Stock is NOT put back automatically — use Stock adjust if goods returned.
export const createCreditNote = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (ctx.staff) return res.status(403).json({ success: false, message: 'Only the owner can cancel an invoice.' });
  try {
    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    if (reason.length < 3) return res.status(400).json({ success: false, message: 'Give a reason for the credit note.' });
    const sale = await Sale.findOne({ _id: req.params.id, owner: ctx.userId });
    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found.' });
    if (sale.creditNote) return res.status(409).json({ success: false, message: 'This invoice already has a credit note.' });
    const refund = Math.max(0, Math.min(Number(req.body?.refund) || 0, sale.amountPaid || 0));

    const profile = await BusinessProfile.findOne({ owner: ctx.userId }).select('tax zatca headerName').lean();
    const zatcaOn = !!(profile?.zatca?.enabled && sale.invoiceNo);
    const issuedAt = new Date();
    const lines = [
      ...(sale.serviceItems || []).map((x) => ({ name: x.name, quantity: x.quantity, unitPrice: x.unitPrice, lineTotal: x.lineTotal })),
      ...(sale.items || []).map((x) => ({ name: x.productName, quantity: x.quantity, unitPrice: x.unitPrice, lineTotal: x.lineTotal })),
    ];
    const actor = await actorFor(ctx, req);
    const cnDoc = {
      owner: ctx.userId, sale: sale._id, saleInvoiceNo: sale.invoiceNo || null, reason, lines,
      subtotal: sale.subtotal, discount: sale.discount || 0, tax: sale.tax, total: sale.total, costTotal: sale.costTotal || 0,
      refunded: refund, staffName: actor.staffName,
      ...(zatcaOn ? {
        invoiceNo: await nextInvoiceNo(ctx.userId), invoiceUuid: newInvoiceUuid(),
        zatca: { issuedAt, qr: zatcaQr({ sellerName: profile.zatca.sellerNameAr || profile.headerName, vatNumber: profile.tax?.number, timestamp: issuedAt, total: sale.total, vatAmount: sale.tax?.amount || 0 }) },
      } : {}),
    };
    // Phase 2 only for invoices that were themselves signed and reported.
    const device = zatcaOn && sale.zatca?.hash ? await activeDevice(ctx.userId) : null;
    const cn = device
      ? await issueSigned(device, profile, specForCreditNote({ ...cnDoc, zatca: { issuedAt } }, sale), (sg) => CreditNote.create({ ...cnDoc, zatca: { issuedAt, qr: sg.qr, icv: sg.icv, hash: sg.hash, xml: sg.xml, report: { status: 'PENDING', attempts: 0 } } }))
      : await CreditNote.create(cnDoc);
    if (device) reportDoc(CreditNote, cn._id).catch((e) => logger.warn('ZATCA report later', { error: e.message }));
    sale.creditNote = cn._id;
    await sale.save();
    logActivity(ctx.userId, ctx.user.role, 'business.credit_note', { sale: String(sale._id), total: sale.total });
    res.status(201).json({ success: true, data: cn });
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, message: 'This invoice already has a credit note.' });
    logger.error('Credit note error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to create the credit note.' });
  }
};

export const getCreditNote = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  try {
    const cn = await CreditNote.findOne({ _id: req.params.id, owner: ctx.userId }).lean();
    if (!cn) return res.status(404).json({ success: false, message: 'Credit note not found.' });
    res.json({ success: true, data: cn });
  } catch (error) {
    logger.error('Get credit note error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load the credit note.' });
  }
};

export const listSales = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'viewReports')) return;
  try {
    const filter = { owner: ctx.userId };
    if (req.query.staffId && mongoose.isValidObjectId(req.query.staffId)) filter.staff = req.query.staffId;
    if (req.query.from || req.query.to) {
      filter.createdAt = {};
      if (req.query.from) filter.createdAt.$gte = new Date(req.query.from);
      if (req.query.to)   filter.createdAt.$lte = new Date(req.query.to);
    }
    const sales = await Sale.find(filter).sort({ createdAt: -1 }).limit(300).lean();
    res.json({ success: true, data: sales });
  } catch (error) {
    logger.error('List sales error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load sales.' });
  }
};

export const getSale = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  try {
    const sale = await Sale.findOne({ _id: req.params.id, owner: ctx.userId }).lean();
    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found.' });
    res.json({ success: true, data: sale });
  } catch (error) {
    logger.error('Get sale error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load sale.' });
  }
};

export const getSalesSummary = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'viewReports')) return;
  try {
    const owner = new mongoose.Types.ObjectId(ctx.userId);
    const now = new Date();
    const startOfDay = new Date(now); startOfDay.setHours(0, 0, 0, 0);
    const startOfWeek = new Date(startOfDay); startOfWeek.setDate(startOfWeek.getDate() - startOfDay.getDay());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const periodTotals = async (since) => {
      const r = await Sale.aggregate([
        { $match: { owner, createdAt: { $gte: since } } },
        { $group: { _id: null, count: { $sum: 1 }, revenue: { $sum: '$total' }, cost: { $sum: '$costTotal' } } },
      ]);
      const row = r[0] || { count: 0, revenue: 0, cost: 0 };
      // Credit notes reverse invoices — take them off revenue and profit.
      const c = (await CreditNote.aggregate([
        { $match: { owner, createdAt: { $gte: since } } },
        { $group: { _id: null, total: { $sum: '$total' }, cost: { $sum: '$costTotal' } } },
      ]))[0] || { total: 0, cost: 0 };
      const revenue = row.revenue - c.total;
      return { count: row.count, revenue, profit: revenue - (row.cost - c.cost) };
    };

    const [today, week, month, byStaff, topProducts] = await Promise.all([
      periodTotals(startOfDay), periodTotals(startOfWeek), periodTotals(startOfMonth),
      Sale.aggregate([
        { $match: { owner, createdAt: { $gte: startOfMonth }, creditNote: null } },
        { $group: { _id: '$staffName', count: { $sum: 1 }, revenue: { $sum: '$total' } } },
        { $sort: { revenue: -1 } },
      ]),
      Sale.aggregate([
        { $match: { owner, createdAt: { $gte: startOfMonth }, creditNote: null } },
        { $unwind: '$items' },
        { $group: { _id: '$items.productName', qty: { $sum: '$items.quantity' }, revenue: { $sum: '$items.lineTotal' } } },
        { $sort: { qty: -1 } }, { $limit: 10 },
      ]),
    ]);
    res.json({ success: true, data: { today, week, month, byStaff, topProducts } });
  } catch (error) {
    logger.error('Sales summary error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load sales summary.' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// CUSTOMERS
// ─────────────────────────────────────────────────────────────────────────────
export const listCustomers = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'viewReports')) return;
  try {
    const owner = new mongoose.Types.ObjectId(ctx.userId);
    const customers = await Sale.aggregate([
      { $match: { owner, customerPhone: { $ne: null } } },
      { $group: { _id: '$customerPhone', name: { $last: '$customerName' }, visits: { $sum: 1 }, totalSpent: { $sum: '$total' }, lastVisit: { $max: '$createdAt' } } },
      { $sort: { totalSpent: -1 } }, { $limit: 300 },
    ]);
    res.json({ success: true, data: customers.map((c) => ({ phone: c._id, name: c.name, visits: c.visits, totalSpent: c.totalSpent, lastVisit: c.lastVisit })) });
  } catch (error) {
    logger.error('List customers error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load customers.' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// STAFF / SALES REPS
// ─────────────────────────────────────────────────────────────────────────────
export const listStaff = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  try {
    // Staff (own-phone login) only need names for the switcher and audit filters:
    // usernames and permissions stay with the owner.
    const fields = ctx.staff ? '_id name role isActive' : '';
    const staff = await StaffMember.find({ owner: ctx.userId }).select(fields).sort({ createdAt: 1 }).lean(); // hashes excluded by select:false
    res.json({ success: true, data: staff });
  } catch (error) {
    logger.error('List staff error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load staff.' });
  }
};

export const createStaff = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageStaff')) return;
  const { name, pin, username, password } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Staff name is required.' });
  if (!pin && !username) return res.status(400).json({ success: false, message: 'Give the staff member a PIN, a username & password, or both.' });
  if (pin && !/^\d{4,6}$/.test(String(pin))) return res.status(400).json({ success: false, message: 'PIN must be 4–6 digits.' });
  if (username) {
    if (!/^[a-z0-9_.]{3,30}$/i.test(String(username).trim())) return res.status(400).json({ success: false, message: 'Username must be 3–30 letters, numbers, dot or underscore.' });
    if (!password || String(password).length < 6) return res.status(400).json({ success: false, message: 'Password must be at least 6 characters.' });
  }

  if (!isAddonActive(ctx.user)) {
    return res.status(402).json({ success: false, message: 'Adding staff is part of the Business Suite upgrade. Upgrade to give each their own tracked login.', code: 'STAFF_REQUIRES_UPGRADE' });
  }
  const seats = seatInfo(ctx.user);
  const activeStaff = await StaffMember.countDocuments({ owner: ctx.userId, isActive: true });
  if (activeStaff >= seats.totalSeats) {
    return res.status(402).json({ success: false, message: `You've used all ${seats.totalSeats} of your staff seats. Buy more seats (₦${seats.perSeatPrice.toLocaleString()} each / 30 days) to add more team members.`, code: 'SEAT_LIMIT_REACHED' });
  }

  try {
    const doc = { owner: ctx.userId, name: name.trim(), role: req.body.role === 'manager' ? 'manager' : 'rep' };
    if (pin) doc.pinHash = await StaffMember.hashPin(pin);
    if (username) { doc.username = String(username).toLowerCase().trim(); doc.passwordHash = await StaffMember.hashPassword(password); }
    if (req.body.permissions && typeof req.body.permissions === 'object') doc.permissions = pick(req.body.permissions, ['sell', 'viewReports', 'manageInventory', 'adjustStock', 'manageStaff', 'dispense', 'reception', 'clinical', 'lab', 'nursing']);
    const staff = await StaffMember.create(doc);
    const obj = staff.toObject(); delete obj.pinHash; delete obj.passwordHash;
    res.status(201).json({ success: true, data: obj });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: 'That username is already taken. Choose another.' });
    logger.error('Create staff error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to add staff.' });
  }
};

export const updateStaff = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageStaff')) return;
  try {
    const set = pick(req.body, ['name', 'role', 'isActive']);
    if (req.body.pin !== undefined) {
      if (!/^\d{4,6}$/.test(String(req.body.pin))) return res.status(400).json({ success: false, message: 'PIN must be 4–6 digits.' });
      set.pinHash = await StaffMember.hashPin(req.body.pin);
    }
    if (req.body.password !== undefined) {
      if (String(req.body.password).length < 6) return res.status(400).json({ success: false, message: 'Password must be at least 6 characters.' });
      set.passwordHash = await StaffMember.hashPassword(req.body.password);
    }
    if (req.body.username !== undefined) {
      if (!/^[a-z0-9_.]{3,30}$/i.test(String(req.body.username).trim())) return res.status(400).json({ success: false, message: 'Username must be 3–30 letters, numbers, dot or underscore.' });
      set.username = String(req.body.username).toLowerCase().trim();
    }
    if (req.body.permissions && typeof req.body.permissions === 'object') {
      set.permissions = pick(req.body.permissions, ['sell', 'viewReports', 'manageInventory', 'adjustStock', 'manageStaff', 'dispense', 'reception', 'clinical', 'lab', 'nursing']);
    }
    const staff = await StaffMember.findOneAndUpdate({ _id: req.params.id, owner: ctx.userId }, { $set: set }, { new: true });
    if (!staff) return res.status(404).json({ success: false, message: 'Staff member not found.' });
    res.json({ success: true, data: staff });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: 'That username is already taken. Choose another.' });
    logger.error('Update staff error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to update staff.' });
  }
};

export const deleteStaff = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageStaff')) return;
  try {
    const staff = await StaffMember.findOneAndUpdate({ _id: req.params.id, owner: ctx.userId }, { $set: { isActive: false } }, { new: true });
    if (!staff) return res.status(404).json({ success: false, message: 'Staff member not found.' });
    res.json({ success: true, message: 'Staff member deactivated.' });
  } catch (error) {
    logger.error('Delete staff error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to remove staff.' });
  }
};

// Shared-device PIN verify (owner authed, resolves WHICH rep is at the counter).
export const verifyStaffPin = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  const { staffId, pin } = req.body;
  if (!staffId || !mongoose.isValidObjectId(staffId) || !pin) return res.status(400).json({ success: false, message: 'Select your name and enter your PIN.' });
  try {
    const staff = await StaffMember.findOne({ _id: staffId, owner: ctx.userId, isActive: true }).select('+pinHash name role');
    if (!staff || !(await staff.comparePin(pin))) return res.status(401).json({ success: false, message: 'Incorrect PIN.' });
    staff.lastActiveAt = new Date();
    await staff.save();
    res.json({ success: true, data: { _id: staff._id, name: staff.name, role: staff.role } });
  } catch (error) {
    logger.error('Verify staff pin error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to verify PIN.' });
  }
};

// Individual staff login on their own phone (PUBLIC route) → scoped token.
export const staffLogin = async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ success: false, message: 'Enter your username and password.' });
  try {
    const staff = await StaffMember.findOne({ username: String(username).toLowerCase().trim(), isActive: true })
      .select('+passwordHash name role permissions owner trialAsOwner trialExpiresAt trialFirstOpenedAt');
    if (!staff || !(await staff.comparePassword(password))) {
      return res.status(401).json({ success: false, message: 'Incorrect username or password.' });
    }
    // A trial owner can also sign in with a username + password (same space as the trial link).
    if (staff.trialAsOwner) {
      if (!staff.trialExpiresAt || staff.trialExpiresAt < new Date()) {
        return res.status(410).json({ success: false, code: 'TRIAL_ENDED', message: 'This free trial has ended. Please contact Xpress Vet to continue.' });
      }
      const tprofile = await BusinessProfile.findOne({ owner: staff.owner }).select('headerName');
      const now = new Date();
      await StaffMember.updateOne({ _id: staff._id }, {
        $set: { lastActiveAt: now, ...(staff.trialFirstOpenedAt ? {} : { trialFirstOpenedAt: now }) },
        $inc: { trialOpens: 1 }, $addToSet: { trialActiveDays: now.toISOString().slice(0, 10) },
      });
      return res.json({ success: true, data: { token: signStaffToken({ staffId: staff._id, ownerId: staff.owner }), staff: {
        id: String(staff._id), name: staff.name, role: staff.role,
        permissions: staff.permissions?.toObject?.() || staff.permissions || {},
        ownerId: String(staff.owner), businessName: tprofile?.headerName || 'My clinic', trial: true, trialExpiresAt: staff.trialExpiresAt,
      } } });
    }
    const owner = await User.findById(staff.owner).select('name businessAddon role');
    if (!owner || !isAddonActive(owner)) {
      return res.status(403).json({ success: false, message: 'Your team\'s Business Suite is not active. Ask the owner to renew.' });
    }
    let businessName = owner.name;
    const profile = await BusinessProfile.findOne({ owner: staff.owner }).select('headerName');
    if (profile?.headerName) businessName = profile.headerName;

    const token = signStaffToken({ staffId: staff._id, ownerId: staff.owner });
    staff.lastActiveAt = new Date();
    await staff.save();
    res.json({ success: true, data: { token, staff: {
      id: String(staff._id), name: staff.name, role: staff.role,
      permissions: staff.permissions?.toObject?.() || staff.permissions || {},
      ownerId: String(staff.owner), businessName,
    } } });
  } catch (error) {
    logger.error('Staff login error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not sign you in. Please try again.' });
  }
};

// POST /business/signup — public. The Business Suite front door: a clinic,
// shop or farm signs up with business name + email + password and goes
// straight in. No vet registration, no verification email (those emails were
// not reaching people abroad). Starts a 30-day Clinic-tier trial.
const SIGNUP_TYPES = { clinic: 'vet', shop: 'shop_owner', farm: 'kennel_owner' };
const COUNTRY_PRESETS = {
  'Saudi Arabia': { currency: 'SAR', currencySymbol: 'SR', tzOffsetMinutes: 180, tax: { enabled: true, name: 'VAT', rate: 15, inclusive: true } },
  'United Arab Emirates': { currency: 'AED', currencySymbol: 'AED', tzOffsetMinutes: 240, tax: { enabled: true, name: 'VAT', rate: 5, inclusive: true } },
  Nigeria: { currency: 'NGN', currencySymbol: '₦', tzOffsetMinutes: 60 },
};
export const businessSignup = async (req, res) => {
  const b = req.body || {};
  const businessName = String(b.businessName || '').trim().slice(0, 120);
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const phone = String(b.phone || '').trim().slice(0, 30) || null;
  const country = String(b.country || '').trim().slice(0, 60) || null;
  const role = SIGNUP_TYPES[b.businessType] || 'vet';
  if (businessName.length < 2) return res.status(400).json({ success: false, message: 'Enter your business name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, message: 'Enter a valid email address.' });
  if (password.length < 8) return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
  try {
    if (await User.exists({ email })) return res.status(409).json({ success: false, code: 'EXISTS', message: 'An account with this email already exists. Please sign in.' });
    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email, password, email_confirm: true,
      user_metadata: { name: businessName, role, businessOnly: true },
    });
    if (error) {
      const exists = /already|registered|exists/i.test(error.message || '');
      return res.status(exists ? 409 : 400).json({ success: false, code: exists ? 'EXISTS' : undefined, message: exists ? 'An account with this email already exists. Please sign in.' : error.message });
    }
    const until = new Date(Date.now() + 30 * 86400000);
    const user = await User.create({
      supabaseId: data.user.id, name: businessName, email, password: 'supabase_managed', role, businessOnly: true,
      businessAddon: { activeUntil: until }, plan: { tier: 'clinic', activeUntil: until }, businessTrialUsedAt: new Date(),
    });
    await BusinessProfile.create({ owner: user._id, headerName: businessName, phone, email, country, ...(COUNTRY_PRESETS[country] || {}) });
    logActivity(user._id, role, 'business.signup', { country });
    res.status(201).json({ success: true, data: { email } });
  } catch (error) {
    logger.error('Business signup error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not create your account. Please try again.' });
  }
};

const SELF_TRIAL_DAYS = 30;
// Eligible: the owner themself (not staff), never trialled, never had the Suite
// (no add-on date, no payment, no paid tier), and not a demo/trial-link account.
const isRealPayment = (ref) => !!ref && !/^admin/i.test(String(ref));
function canSelfTrial(ctx) {
  const u = ctx?.user;
  if (!u || ctx.staff) return false;
  if (u.businessTrialUsedAt) return false;
  // Already on the Suite right now, or ever paid for it → no trial. An old
  // admin gift that has expired (e.g. the Oct 2026 3-day trial) does not count.
  const now = Date.now();
  if (u.businessAddon?.activeUntil && new Date(u.businessAddon.activeUntil).getTime() > now) return false;
  if (u.plan?.tier && u.plan.tier !== 'free' && u.plan.activeUntil && new Date(u.plan.activeUntil).getTime() > now) return false;
  if (isRealPayment(u.businessAddon?.lastPaymentReference) || isRealPayment(u.plan?.lastPaymentReference)) return false;
  if (/@(trial|demo)\.xpressvet\.invalid$/i.test(u.email || '')) return false;
  return true;
}

// POST /business/trial/self — owner only. Starts the one-time 30-day free
// trial (Clinic plan) for an existing account. Atomic: a double tap or a
// second device cannot start it twice.
export const startSelfTrial = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (ctx.staff) return res.status(403).json({ success: false, message: 'Only the clinic owner can start the free trial.' });
  if (!canSelfTrial(ctx)) return res.status(409).json({ success: false, code: 'NOT_ELIGIBLE', message: 'The free trial has already been used on this account.' });
  try {
    const now = new Date();
    const until = new Date(now.getTime() + SELF_TRIAL_DAYS * 86400000);
    const updated = await User.findOneAndUpdate(
      { _id: ctx.userId, businessTrialUsedAt: null, $or: [{ 'businessAddon.activeUntil': null }, { 'businessAddon.activeUntil': { $lte: now } }] },
      { $set: { businessTrialUsedAt: now, 'businessAddon.activeUntil': until, plan: { tier: 'clinic', activeUntil: until, lastPaymentReference: null } } },
      { new: true },
    );
    if (!updated) return res.status(409).json({ success: false, code: 'NOT_ELIGIBLE', message: 'The free trial has already been used on this account.' });
    const country = ['NG', 'SA', 'GH'].includes(String(req.body?.country || '').toUpperCase()) ? String(req.body.country).toUpperCase() : 'NG';
    if (!(await BusinessProfile.exists({ owner: ctx.userId }))) {
      await BusinessProfile.create({ owner: ctx.userId, headerName: updated.name || 'My clinic', email: updated.email, country, ...(COUNTRY_PRESETS[country] || {}) });
    }
    logActivity(ctx.userId, updated.role, 'business.self_trial', { days: SELF_TRIAL_DAYS });
    res.json({ success: true, data: { activeUntil: until, days: SELF_TRIAL_DAYS } });
  } catch (error) {
    logger.error('Self trial error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not start the free trial. Please try again.' });
  }
};

// POST /business/trial/start { code } — public. Opens a no-password trial
// (created by scripts/create-trial.mjs). Returns a token like staff login.
export const startTrial = async (req, res) => {
  const code = String(req.body?.code || '').trim();
  if (!/^[A-Za-z0-9]{8,40}$/.test(code)) return res.status(400).json({ success: false, message: 'This trial link is not valid.' });
  try {
    const staff = await StaffMember.findOne({ trialCode: code, isActive: true, trialAsOwner: true }).select('name role permissions owner trialExpiresAt trialFirstOpenedAt');
    if (!staff) return res.status(404).json({ success: false, message: 'This trial link is not valid.' });
    if (!staff.trialExpiresAt || staff.trialExpiresAt < new Date()) {
      return res.status(410).json({ success: false, code: 'TRIAL_ENDED', message: 'This free trial has ended. Please contact Xpress Vet to continue.' });
    }
    const profile = await BusinessProfile.findOne({ owner: staff.owner }).select('headerName');
    const token = signStaffToken({ staffId: staff._id, ownerId: staff.owner });
    // Usage tracking: count every opening of the trial link.
    const now = new Date();
    await StaffMember.updateOne({ _id: staff._id }, {
      $set: { lastActiveAt: now, ...(staff.trialFirstOpenedAt ? {} : { trialFirstOpenedAt: now }) },
      $inc: { trialOpens: 1 }, $addToSet: { trialActiveDays: now.toISOString().slice(0, 10) },
    });
    res.json({ success: true, data: { token, staff: {
      id: String(staff._id), name: staff.name, role: 'owner', permissions: { sell: true, viewReports: true, manageInventory: true, adjustStock: true, manageStaff: true, dispense: true },
      ownerId: String(staff.owner), businessName: profile?.headerName || 'My clinic', trial: true, trialExpiresAt: staff.trialExpiresAt,
    } } });
  } catch (error) {
    logger.error('Start trial error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not open the trial. Please try again.' });
  }
};

// POST /business/demo/start { country: 'NG'|'SA', role } — public. Opens the
// shared DEMO clinic (made-up sample data, refilled each day) as one of five
// roles, each with the same permissions a real clinic would give that person.
export const startDemo = async (req, res) => {
  const cc = String(req.body?.country || 'NG').toUpperCase();
  const role = String(req.body?.role || 'owner').toLowerCase();
  if (!DEMO_COUNTRIES.includes(cc) || !DEMO_ROLES[role]) return res.status(400).json({ success: false, message: 'This demo link is not valid.' });
  try {
    const ownerStaff = await StaffMember.findOne({ demoRole: 'owner', demoCountry: cc, isActive: true }).select('owner demoResetAt');
    if (!ownerStaff) return res.status(404).json({ success: false, message: 'The demo is not available right now. Please message Xpress Vet on WhatsApp.' });
    await resetDemoIfStale(ownerStaff, cc);
    const staff = await StaffMember.findOne({ owner: ownerStaff.owner, demoRole: role, isActive: true }).select('name role permissions owner trialAsOwner trialExpiresAt');
    if (!staff) return res.status(404).json({ success: false, message: 'This demo role is not available.' });
    const token = signStaffToken({ staffId: staff._id, ownerId: staff.owner });
    const now = new Date();
    StaffMember.updateOne({ _id: staff._id }, { $set: { lastActiveAt: now }, $inc: { trialOpens: 1 }, $addToSet: { trialActiveDays: now.toISOString().slice(0, 10) } }).catch(() => {});
    const isOwner = role === 'owner';
    const perms = staff.permissions?.toObject?.() || staff.permissions || {};
    res.json({ success: true, data: { token, staff: {
      id: String(staff._id), name: staff.name, role: isOwner ? 'owner' : staff.role, permissions: perms,
      ownerId: String(staff.owner), businessName: 'Demo Veterinary Clinic', demo: true, demoRole: role, demoCountry: cc,
      ...(isOwner ? { trial: true, trialExpiresAt: staff.trialExpiresAt } : {}),
    } } });
  } catch (error) {
    logger.error('Start demo error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not open the demo. Please try again.' });
  }
};

// Staff self profile (staff token).
export const staffMe = async (req, res) => {
  if (!req.staffActor) return res.status(400).json({ success: false, message: 'Not a staff session.' });
  try {
    const staff = await StaffMember.findOne({ _id: req.staffActor.id, owner: req.businessOwnerId, isActive: true }).select('name role permissions');
    if (!staff) return res.status(401).json({ success: false, message: 'Access revoked.' });
    res.json({ success: true, data: { staff: { id: String(staff._id), name: staff.name, role: staff.role, permissions: staff.permissions } } });
  } catch (error) {
    logger.error('Staff me error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load profile.' });
  }
};


// ─────────────────────────────────────────────────────────────────────────────
// CLINIC USE — consumables and drugs taken from the store for treatment or
// ward use (not sold): IV fluids, cotton wool, syringes, injectables…
// Stock comes down at once, each line is attributed (who, when, which
// patient/visit) and costed, so the owner can see where the store goes.
// ─────────────────────────────────────────────────────────────────────────────
const qty2 = (v) => Math.round((Number(v) || 0) * 100) / 100; // allow 2.5 ml etc.

// POST /clinic-use { items:[{productId, quantity}], patientId?, treatmentId?, note? }
export const recordClinicUse = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'sell')) return;
  if (heldForWrite(ctx, res)) return;
  const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 50) : [];
  if (!items.length) return res.status(400).json({ success: false, message: 'Add at least one item used.' });
  const note = String(req.body.note || '').trim().slice(0, 300) || null;
  const done = [];
  try {
    const links = await resolveClinicalLinks(ctx.userId, req.body);
    if (links.error) return res.status(404).json({ success: false, message: links.error });
    const ids = items.map((i) => i.productId).filter((id) => mongoose.isValidObjectId(id));
    const products = await Product.find({ _id: { $in: ids }, owner: ctx.userId, isActive: true });
    const byId = new Map(products.map((p) => [String(p._id), p]));
    const lines = [];
    for (const raw of items) {
      const p = byId.get(String(raw.productId)); const q = qty2(raw.quantity);
      if (!p) return res.status(404).json({ success: false, message: 'One of the items is no longer in the store list.' });
      if (q <= 0) return res.status(400).json({ success: false, message: `Enter how much ${p.name} was used.` });
      lines.push({ p, q });
    }
    const actor = await actorFor(ctx, req);
    const usage = new mongoose.Types.ObjectId();
    for (const { p, q } of lines) {
      const ok = await Product.findOneAndUpdate({ _id: p._id, owner: ctx.userId, quantity: { $gte: q } }, { $inc: { quantity: -q } }, { new: true });
      if (!ok) {
        for (const d of done) await Product.updateOne({ _id: d.p._id, owner: ctx.userId }, { $inc: { quantity: d.q } });
        return res.status(409).json({ success: false, code: 'INSUFFICIENT_STOCK', message: `The store shows only ${p.quantity} ${p.unit || ''} of ${p.name}. Restock it or correct the count first.` });
      }
      done.push({ p, q, after: ok.quantity });
    }
    const movements = [];
    for (const { p, q, after } of done) {
      let lotNote = null;
      if (p.trackBatches) {
        const { touched } = await depleteBatches(ctx.userId, p._id, q, p.stockPolicy);
        if (touched.length) lotNote = touched.map((t) => `${t.lotNumber || 'lot'}×${t.taken}`).join(', ');
      }
      movements.push({ owner: ctx.userId, product: p._id, productName: p.name, type: 'clinic_use',
        quantityChange: -q, quantityBefore: after + q, quantityAfter: after,
        unitCostAtUse: p.costPrice || 0, reason: [note || (links.patient ? 'Used in treatment' : 'Used in clinic'), lotNote].filter(Boolean).join(' · '),
        staff: actor.staffId, staffName: actor.staffName, patient: links.patient, treatment: links.treatment, usage });
    }
    await StockMovement.insertMany(movements);
    logActivity(ctx.userId, ctx.user.role, 'business.clinic_use', { items: movements.length, staff: actor.staffName });
    res.status(201).json({ success: true, data: { usage, items: movements.length,
      cost: Math.round(movements.reduce((s, m) => s + (m.unitCostAtUse || 0) * -m.quantityChange, 0) * 100) / 100 } });
  } catch (error) {
    for (const d of done) await Product.updateOne({ _id: d.p._id, owner: ctx.userId }, { $inc: { quantity: d.q } }).catch(() => {});
    logger.error('Clinic use error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to record the items used.' });
  }
};

// GET /clinic-use?patientId=&treatmentId=&from=&to= — usage entries, newest first.
export const listClinicUse = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  try {
    const f = { owner: ctx.userId, type: 'clinic_use' };
    if (req.query.patientId && mongoose.isValidObjectId(req.query.patientId)) f.patient = req.query.patientId;
    if (req.query.treatmentId && mongoose.isValidObjectId(req.query.treatmentId)) f.treatment = req.query.treatmentId;
    if (req.query.from || req.query.to) { f.createdAt = {}; if (req.query.from) f.createdAt.$gte = new Date(req.query.from); if (req.query.to) f.createdAt.$lte = new Date(req.query.to); }
    const moves = await StockMovement.find(f).sort({ createdAt: -1 }).limit(1000).populate('patient', 'name species').lean();
    const groups = new Map();
    for (const m of moves) {
      const k = String(m.usage || m._id);
      if (!groups.has(k)) groups.set(k, { usage: k, at: m.createdAt, by: m.staffName, note: m.reason, patient: m.patient ? { _id: m.patient._id, name: m.patient.name, species: m.patient.species || null } : null, treatment: m.treatment || null, items: [], cost: 0 });
      const g = groups.get(k);
      g.items.push({ product: m.product, name: m.productName, quantity: -m.quantityChange });
      g.cost = Math.round((g.cost + (m.unitCostAtUse || 0) * -m.quantityChange) * 100) / 100;
    }
    res.json({ success: true, data: [...groups.values()].slice(0, 200) });
  } catch (error) {
    logger.error('List clinic use error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load clinic use.' });
  }
};

// GET /store-report?from=&to= — what came in and where it went, per item, with cost.
export const getStoreReport = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'viewReports')) return;
  try {
    const to = req.query.to ? new Date(req.query.to) : new Date();
    const from = req.query.from ? new Date(req.query.from) : new Date(to.getFullYear(), to.getMonth(), 1);
    const [products, moves] = await Promise.all([
      Product.find({ owner: ctx.userId }).select('name unit quantity costPrice isActive isControlled').lean(),
      StockMovement.find({ owner: ctx.userId, createdAt: { $gte: from, $lte: to } }).select('product type quantityChange unitCost unitCostAtUse unitPrice patient').lean(),
    ]);
    const rows = new Map(products.map((p) => [String(p._id), { _id: p._id, name: p.name, unit: p.unit, onHand: p.quantity, isControlled: !!p.isControlled,
      cameIn: 0, sold: 0, clinicUse: 0, damaged: 0, adjusted: 0, returned: 0, clinicUseCost: 0, lostCost: 0, cost: p.costPrice || 0 }]));
    for (const m of moves) {
      const r = rows.get(String(m.product)); if (!r) continue;
      const q = m.quantityChange;
      if (m.type === 'initial' || m.type === 'restock') r.cameIn += q;
      else if (m.type === 'sale') r.sold += -q;
      else if (m.type === 'return') r.returned += q;
      else if (m.type === 'clinic_use') { r.clinicUse += -q; r.clinicUseCost += -q * (m.unitCostAtUse ?? r.cost); }
      else if (m.type === 'damage') { r.damaged += -q; r.lostCost += -q * r.cost; }
      else if (m.type === 'adjustment') { r.adjusted += q; if (q < 0) r.lostCost += -q * r.cost; }
    }
    const round = (n) => Math.round(n * 100) / 100;
    const list = [...rows.values()].filter((r) => r.cameIn || r.sold || r.clinicUse || r.damaged || r.adjusted || r.returned)
      .map((r) => ({ ...r, cameIn: round(r.cameIn), sold: round(r.sold), clinicUse: round(r.clinicUse), damaged: round(r.damaged), adjusted: round(r.adjusted), clinicUseCost: round(r.clinicUseCost), lostCost: round(r.lostCost) }))
      .sort((a, b) => (b.clinicUseCost + b.lostCost) - (a.clinicUseCost + a.lostCost) || a.name.localeCompare(b.name));
    const sum = (k) => round(list.reduce((s, r) => s + r[k], 0));
    const useMoves = moves.filter((m) => m.type === 'clinic_use');
    res.json({ success: true, data: {
      from, to, items: list,
      totals: { clinicUseCost: sum('clinicUseCost'), lostCost: sum('lostCost'), clinicUseEntries: useMoves.length,
        onPatients: useMoves.filter((m) => m.patient).length, generalUse: useMoves.filter((m) => !m.patient).length },
    } });
  } catch (error) {
    logger.error('Store report error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to build the store report.' });
  }
};


// ── REORDER LIST + SUPPLIER ORDERS ───────────────────────────────────────────
// Reorder point = the item's low-stock level, OR fewer than 14 days left at the
// last 30 days' rate of use (sales + clinic use + damage). Suggested order ≈ a
// 30-day supply (or the item's usual order size), minus what is already on
// order. Follows common vet-practice inventory guidance: usage + lead time,
// "two weeks left → order a month", and show open orders to avoid duplicates.
const DAY_MS = 86400000;

// GET /business/reorder
export const getReorderList = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageInventory')) return;
  try {
    const owner = new mongoose.Types.ObjectId(String(ctx.userId));
    const since = new Date(Date.now() - 30 * DAY_MS);
    const [products, used, open, expiring] = await Promise.all([
      Product.find({ owner, isActive: true }).select('name unit quantity lowStockThreshold reorderQty supplier costPrice trackBatches').lean(),
      StockMovement.aggregate([
        { $match: { owner, createdAt: { $gte: since }, type: { $in: ['sale', 'clinic_use', 'damage'] } } },
        { $group: { _id: '$product', used: { $sum: { $abs: '$quantityChange' } } } },
      ]),
      PurchaseOrder.find({ owner, status: 'ordered' }).select('number lines').lean(),
      Batch.aggregate([
        { $match: { owner, isActive: true, quantity: { $gt: 0 }, expiryDate: { $ne: null, $lte: new Date(Date.now() + 60 * DAY_MS) } } },
        { $group: { _id: '$product', qty: { $sum: '$quantity' }, first: { $min: '$expiryDate' } } },
      ]),
    ]);
    const usedBy = Object.fromEntries(used.map((u) => [String(u._id), u.used]));
    const expBy = Object.fromEntries(expiring.map((e) => [String(e._id), e]));
    const onOrder = {}; const onOrderNo = {};
    for (const po of open) for (const l of po.lines) { const k = String(l.product); onOrder[k] = (onOrder[k] || 0) + Math.max(0, l.quantity - (l.receivedQty || 0)); onOrderNo[k] = po.number; }
    const items = [];
    for (const p of products) {
      const k = String(p._id);
      const perDay = (usedBy[k] || 0) / 30;
      const daysLeft = perDay > 0 ? Math.floor(p.quantity / perDay) : null;
      const low = p.quantity <= (p.lowStockThreshold || 0);
      const soon = daysLeft !== null && daysLeft < 14;
      if (!low && !soon) continue;
      const month = Math.ceil(perDay * 30);
      const target = p.reorderQty || Math.max(month, (p.lowStockThreshold || 0) * 2, 1);
      const suggested = Math.max(0, Math.ceil(target - (onOrder[k] || 0)));
      items.push({
        productId: k, name: p.name, unit: p.unit, quantity: p.quantity, lowStockThreshold: p.lowStockThreshold, reorderQty: p.reorderQty ?? null,
        usedLast30: usedBy[k] || 0, daysLeft, reason: low ? 'low' : 'running_out', suggested, unitCost: p.costPrice || 0,
        supplier: p.supplier || null, onOrder: onOrder[k] || 0, onOrderNumber: onOrderNo[k] || null,
        expiringSoon: expBy[k] ? { quantity: expBy[k].qty, firstExpiry: expBy[k].first } : null,
      });
    }
    items.sort((a, b) => (a.supplier || '~').localeCompare(b.supplier || '~') || (a.daysLeft ?? -1) - (b.daysLeft ?? -1));
    res.json({ success: true, data: { items, openOrders: open.length } });
  } catch (error) {
    logger.error('Reorder list error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not build the reorder list.' });
  }
};

// GET /business/purchase-orders?status=ordered|received|cancelled
export const listPurchaseOrders = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageInventory')) return;
  try {
    const q = { owner: ctx.userId };
    if (['ordered', 'received', 'cancelled'].includes(req.query.status)) q.status = req.query.status;
    const rows = await PurchaseOrder.find(q).sort({ createdAt: -1 }).limit(100).lean();
    res.json({ success: true, data: rows });
  } catch (error) {
    logger.error('List POs error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not load orders.' });
  }
};

// POST /business/purchase-orders { supplier, note, lines: [{ productId, quantity, unitCost }] }
export const createPurchaseOrder = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageInventory')) return;
  try {
    const raw = Array.isArray(req.body.lines) ? req.body.lines.slice(0, 200) : [];
    const ids = raw.map((l) => l.productId).filter((id) => mongoose.isValidObjectId(id));
    const prods = await Product.find({ _id: { $in: ids }, owner: ctx.userId }).select('name unit costPrice').lean();
    const byId = Object.fromEntries(prods.map((p) => [String(p._id), p]));
    const lines = [];
    for (const l of raw) {
      const p = byId[String(l.productId)]; const q = parseInt(l.quantity, 10);
      if (!p || !(q > 0)) continue;
      const c = Number(l.unitCost);
      lines.push({ product: p._id, name: p.name, unit: p.unit, quantity: q, unitCost: Number.isFinite(c) && c >= 0 ? c : (p.costPrice || 0) });
    }
    if (!lines.length) return res.status(400).json({ success: false, message: 'Add at least one item with a quantity.' });
    const year = new Date().getFullYear(); const prefix = `PO-${year}-`;
    const n = await PurchaseOrder.countDocuments({ owner: ctx.userId, number: { $regex: `^${prefix}` } });
    const actor = await actorFor(ctx, req);
    const po = await PurchaseOrder.create({
      owner: ctx.userId, number: `${prefix}${String(n + 1).padStart(4, '0')}`, supplier: String(req.body.supplier || '').trim().slice(0, 120) || null,
      note: String(req.body.note || '').trim().slice(0, 500) || undefined, lines, createdByName: actor.staffName,
    });
    res.status(201).json({ success: true, data: po });
  } catch (error) {
    logger.error('Create PO error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not save the order.' });
  }
};

// POST /business/purchase-orders/:id/receive { lines: [{ productId, quantity, unitCost?, lotNumber?, expiryDate? }] }
// Each received line restocks the product (new lot for tracked items) and is
// logged in the stock history as a restock with the PO number.
export const receivePurchaseOrder = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageInventory')) return;
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Order not found.' });
  try {
    // Claim the order first so two people can't receive it twice.
    const po = await PurchaseOrder.findOneAndUpdate({ _id: req.params.id, owner: ctx.userId, status: 'ordered' }, { $set: { status: 'received', receivedAt: new Date() } }, { new: true });
    if (!po) return res.status(409).json({ success: false, message: 'This order was already received or cancelled.' });
    const actor = await actorFor(ctx, req);
    const given = Array.isArray(req.body.lines) ? req.body.lines : null;
    let count = 0;
    for (const line of po.lines) {
      const g = given ? given.find((x) => String(x.productId) === String(line.product)) : null;
      const qty = given ? parseInt(g?.quantity, 10) : line.quantity;
      if (!(qty > 0)) continue;
      const p = await Product.findOne({ _id: line.product, owner: ctx.userId });
      if (!p) continue;
      const c = g && g.unitCost !== undefined && g.unitCost !== '' ? Number(g.unitCost) : line.unitCost;
      const unitCost = Number.isFinite(c) && c >= 0 ? c : p.costPrice;
      const updated = await Product.findOneAndUpdate({ _id: p._id, owner: ctx.userId }, { $inc: { quantity: qty }, $set: { costPrice: unitCost } }, { new: true });
      if (p.trackBatches) {
        await Batch.create({ owner: ctx.userId, product: p._id, productName: p.name, lotNumber: String(g?.lotNumber || '').trim() || null,
          expiryDate: g?.expiryDate ? new Date(g.expiryDate) : null, quantity: qty, received: qty, costPrice: unitCost });
      }
      await recordMovement({ owner: ctx.userId, product: p._id, productName: p.name, type: 'restock', quantityChange: qty,
        quantityBefore: updated.quantity - qty, quantityAfter: updated.quantity, unitCost, reason: `${po.number}${g?.lotNumber ? ` · Lot ${g.lotNumber}` : ''}`,
        staff: actor.staffId, staffName: actor.staffName });
      line.receivedQty = qty; count += 1;
    }
    po.receivedByName = actor.staffName;
    await po.save();
    res.json({ success: true, data: po, received: count });
  } catch (error) {
    logger.error('Receive PO error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not receive the order.' });
  }
};

// POST /business/purchase-orders/:id/cancel
export const cancelPurchaseOrder = async (req, res) => {
  const ctx = await requireOwner(req, res);
  if (!ctx) return;
  if (blocked(ctx, res, 'manageInventory')) return;
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Order not found.' });
  const po = await PurchaseOrder.findOneAndUpdate({ _id: req.params.id, owner: ctx.userId, status: 'ordered' }, { $set: { status: 'cancelled' } }, { new: true });
  if (!po) return res.status(409).json({ success: false, message: 'Only open orders can be cancelled.' });
  res.json({ success: true, data: po });
};
