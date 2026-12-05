// ─────────────────────────────────────────────────────────────────────────────
// Practice billing: the clinic's fee list and a patient's invoices / balances.
// The invoice itself is a Sale (POST /api/v1/business/sales with services,
// items and treatmentId) so stock, receipts, day-close and reports all keep
// working from one place.
// ─────────────────────────────────────────────────────────────────────────────
import FeeItem from '../models/FeeItem.js';
import Sale from '../models/Sale.js';
import Patient from '../models/Patient.js';
import Client from '../models/Client.js';
import CreditNote from '../models/CreditNote.js';
import BusinessProfile from '../models/BusinessProfile.js';
import logger from '../lib/logger.js';
import { requireVet } from './practice.controller.js';
import { businessIdentity } from './business.reports.controller.js';

// A sensible starting list a vet can edit — prices left at 0 so we never
// guess what a clinic charges.
export const STARTER_FEES = [
  ['Consultation', 'Consultation'], ['Re-check / Follow-up', 'Consultation'], ['Emergency consultation', 'Consultation'],
  ['House call (call-out fee)', 'Consultation'], ['Farm visit', 'Consultation'],
  ['Vaccination (administration)', 'Preventive'], ['Deworming (administration)', 'Preventive'],
  ['Injection', 'Procedure'], ['Wound dressing', 'Procedure'], ['Ear cleaning / flush', 'Procedure'],
  ['IV fluids (per day)', 'Procedure'], ['Spay', 'Surgery'], ['Castration', 'Surgery'],
  ['Skin scraping', 'Laboratory'], ['Faecal exam', 'Laboratory'], ['Blood test (CBC)', 'Laboratory'],
  ['Hospitalisation (per day)', 'Boarding'], ['Health certificate', 'Certificate'],
];

const clean = (b) => {
  const out = {};
  if (b.name !== undefined) out.name = String(b.name).trim().slice(0, 140);
  if (b.category !== undefined) out.category = String(b.category || 'Other').trim().slice(0, 60);
  if (b.price !== undefined) { const n = Number(b.price); if (Number.isFinite(n) && n >= 0) out.price = Math.round(n * 100) / 100; }
  return out;
};

export const listFees = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    let fees = await FeeItem.find({ owner: ctx.userId, isActive: true }).sort({ category: 1, name: 1 }).lean();
    // First time: give them the starter list to price.
    if (!fees.length && req.query.seed !== '0' && !(await FeeItem.exists({ owner: ctx.userId }))) {
      await FeeItem.insertMany(STARTER_FEES.map(([name, category]) => ({ owner: ctx.userId, name, category, price: 0 })));
      fees = await FeeItem.find({ owner: ctx.userId, isActive: true }).sort({ category: 1, name: 1 }).lean();
    }
    res.json({ success: true, data: fees });
  } catch (error) {
    logger.error('List fees error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load the fee list.' });
  }
};

export const createFee = async (req, res) => {
  const ctx = await requireVet(req, res, { ownerOnly: true });
  if (!ctx) return;
  const f = clean(req.body);
  if (!f.name) return res.status(400).json({ success: false, message: 'Enter the service name.' });
  if (f.price === undefined) return res.status(400).json({ success: false, message: 'Enter a valid price.' });
  try {
    const fee = await FeeItem.create({ owner: ctx.userId, ...f });
    res.status(201).json({ success: true, data: fee });
  } catch (error) {
    logger.error('Create fee error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to add the fee.' });
  }
};

export const updateFee = async (req, res) => {
  const ctx = await requireVet(req, res, { ownerOnly: true });
  if (!ctx) return;
  try {
    const fee = await FeeItem.findOneAndUpdate({ _id: req.params.id, owner: ctx.userId }, { $set: clean(req.body) }, { new: true, runValidators: true });
    if (!fee) return res.status(404).json({ success: false, message: 'Fee not found.' });
    res.json({ success: true, data: fee });
  } catch (error) {
    logger.error('Update fee error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to update the fee.' });
  }
};

export const deleteFee = async (req, res) => {
  const ctx = await requireVet(req, res, { ownerOnly: true });
  if (!ctx) return;
  try {
    const r = await FeeItem.updateOne({ _id: req.params.id, owner: ctx.userId }, { $set: { isActive: false } });
    if (!r.matchedCount) return res.status(404).json({ success: false, message: 'Fee not found.' });
    res.json({ success: true, message: 'Removed from the fee list.' });
  } catch (error) {
    logger.error('Delete fee error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to remove the fee.' });
  }
};

// GET /patients/:patientId/invoices — bills for one patient with balances.
export const listPatientInvoices = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    const patient = await Patient.findOne({ _id: req.params.patientId, vet: ctx.userId }).select('_id').lean();
    if (!patient) return res.status(404).json({ success: false, message: 'Patient not found.' });
    const sales = await Sale.find({ owner: ctx.userId, patient: patient._id }).sort({ createdAt: -1 }).limit(100).lean();
    res.json({ success: true, data: sales.map(withBalance) });
  } catch (error) {
    logger.error('List patient invoices error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load invoices.' });
  }
};

// GET /outstanding — every unpaid / part-paid bill, biggest first.
export const listOutstanding = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    const sales = await Sale.find({ owner: ctx.userId, creditNote: null, $expr: { $gt: ['$total', '$amountPaid'] } })
      .populate('patient', 'name species').sort({ createdAt: -1 }).limit(300).lean();
    const rows = sales.map(withBalance).sort((a, b) => b.balance - a.balance);
    res.json({ success: true, data: rows, totalOwed: Math.round(rows.reduce((s, r) => s + r.balance, 0) * 100) / 100 });
  } catch (error) {
    logger.error('List outstanding error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load outstanding bills.' });
  }
};

export function withBalance(s) {
  const balance = Math.round(((s.total || 0) - (s.amountPaid || 0)) * 100) / 100;
  return { ...s, balance: balance > 0 ? balance : 0, paymentStatus: balance <= 0 ? 'paid' : (s.amountPaid > 0 ? 'part_paid' : 'unpaid') };
}

// ── Monthly client statement ─────────────────────────────────────────────────
/**
 * Pure. Given every bill of one client (with its payments), build the
 * statement for [start, end): balance brought forward, each bill and payment
 * in date order with a running balance, and the balance carried forward.
 * Older bills with no payments[] list count amountPaid as paid on the bill date.
 */
export function buildStatement(sales, start, end) {
  const t = (d) => new Date(d).getTime();
  const s0 = t(start); const e0 = t(end);
  const r2 = (n) => Math.round(n * 100) / 100;
  let opening = 0;
  const lines = [];
  for (const s of sales) {
    const created = t(s.createdAt);
    if (created >= e0) continue;
    const ref = String(s._id).slice(-6).toUpperCase();
    const pays = (s.payments && s.payments.length)
      ? s.payments.map((p) => ({ at: p.at || s.createdAt, amount: Number(p.amount) || 0, method: p.method }))
      : (s.amountPaid ? [{ at: s.createdAt, amount: Number(s.amountPaid) || 0, method: s.paymentMethod }] : []);
    if (created < s0) opening += s.total || 0;
    else {
      const what = [...(s.serviceItems || []).map((x) => x.name), ...(s.items || []).map((x) => x.productName)].filter(Boolean);
      lines.push({ date: s.createdAt, type: 'bill', ref, saleId: String(s._id), patient: s.patient?.name || null,
        description: what.join(', ').slice(0, 160) || 'Bill', charge: r2(s.total || 0), discount: s.discount || 0 });
    }
    // A credit note cancels the bill; any money handed back re-adds to what's owed.
    if (s.credit) {
      const at = Math.max(t(s.credit.createdAt), created);
      if (at < e0) {
        const amt = (s.credit.total || 0) - (s.credit.refunded || 0);
        if (at < s0) opening -= amt;
        else lines.push({ date: new Date(at), type: 'credit', ref, saleId: String(s._id), description: `Credit note — ${s.credit.reason || 'bill cancelled'}${s.credit.refunded ? ` (refunded ${s.credit.refunded})` : ''}`, paid: r2(amt) });
      }
    }
    for (const p of pays) {
      // A payment taken with the bill can be stamped a few ms before the bill
      // itself is saved — never list a payment ahead of its own bill.
      const at = Math.max(t(p.at), created);
      p.at = new Date(at);
      if (at >= e0) continue;
      if (at < s0) opening -= p.amount;
      else lines.push({ date: p.at, type: 'payment', ref, saleId: String(s._id), description: `Payment${p.method ? ` (${p.method})` : ''}`, paid: r2(p.amount) });
    }
  }
  // Bill before its own payment when they share a timestamp.
  lines.sort((a, b) => t(a.date) - t(b.date) || (a.type === 'bill' ? -1 : 1));
  let bal = r2(opening);
  let charges = 0; let paid = 0;
  for (const l of lines) {
    if (l.type === 'bill') { bal = r2(bal + l.charge); charges += l.charge; }
    else if (l.type === 'credit') { bal = r2(bal - l.paid); charges -= l.paid; }
    else { bal = r2(bal - l.paid); paid += l.paid; }
    l.balance = bal;
  }
  return { openingBalance: r2(opening), charges: r2(charges), paid: r2(paid), closingBalance: bal, lines };
}

// GET /clients/:clientId/statement?month=YYYY-MM  (defaults to this month)
export const getClientStatement = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    const client = await Client.findOne({ _id: req.params.clientId, vet: ctx.userId }).select('name phone email address').lean();
    if (!client) return res.status(404).json({ success: false, message: 'Client not found.' });
    const profile = await BusinessProfile.findOne({ owner: ctx.userId }).select('tzOffsetMinutes').lean();
    const off = typeof profile?.tzOffsetMinutes === 'number' ? profile.tzOffsetMinutes : 60;
    const local = new Date(Date.now() + off * 60000);
    const ym = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : local.toISOString().slice(0, 7);
    const [y, m] = ym.split('-').map(Number);
    if (m < 1 || m > 12) return res.status(400).json({ success: false, message: 'Pick a valid month.' });
    const start = new Date(Date.UTC(y, m - 1, 1) - off * 60000);
    const end = new Date(Date.UTC(y, m, 1) - off * 60000);

    const patientIds = (await Patient.find({ vet: ctx.userId, client: client._id }).select('_id').lean()).map((p) => p._id);
    const sales = await Sale.find({ owner: ctx.userId, createdAt: { $lt: end }, $or: [{ client: client._id }, { patient: { $in: patientIds } }] })
      .populate('patient', 'name').sort({ createdAt: 1 }).lean();
    const cnIds = sales.map((x) => x.creditNote).filter(Boolean);
    if (cnIds.length) {
      const cns = await CreditNote.find({ _id: { $in: cnIds }, owner: ctx.userId }).select('total refunded reason createdAt').lean();
      const byId = new Map(cns.map((c) => [String(c._id), c]));
      for (const x of sales) if (x.creditNote) x.credit = byId.get(String(x.creditNote)) || null;
    }
    const { business } = await businessIdentity(ctx.userId);
    res.json({ success: true, data: { month: ym, client, business, ...buildStatement(sales, start, end) } });
  } catch (error) {
    logger.error('Client statement error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to build the statement.' });
  }
};
