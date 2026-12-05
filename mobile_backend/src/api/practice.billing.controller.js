// ─────────────────────────────────────────────────────────────────────────────
// Practice billing: the clinic's fee list and a patient's invoices / balances.
// The invoice itself is a Sale (POST /api/v1/business/sales with services,
// items and treatmentId) so stock, receipts, day-close and reports all keep
// working from one place.
// ─────────────────────────────────────────────────────────────────────────────
import FeeItem from '../models/FeeItem.js';
import Sale from '../models/Sale.js';
import Patient from '../models/Patient.js';
import logger from '../lib/logger.js';
import { requireVet } from './practice.controller.js';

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
    const sales = await Sale.find({ owner: ctx.userId, $expr: { $gt: ['$total', '$amountPaid'] } })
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
