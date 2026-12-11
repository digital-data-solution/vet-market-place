// ─────────────────────────────────────────────────────────────────────────────
// Estimates (owner approves before treatment, later billed) and signed consent
// forms. Front desk or the vet can prepare and collect signatures.
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import Patient from '../models/Patient.js';
import Estimate from '../models/Estimate.js';
import ConsentForm from '../models/ConsentForm.js';
import Sale from '../models/Sale.js';
import logger from '../lib/logger.js';
import { requireVet } from './practice.controller.js';

const perms = (ctx) => ctx.staff?.permissions || {};
const canDocs = (ctx) => ctx.isOwner || perms(ctx).reception || perms(ctx).clinical;
const deny = (res) => res.status(403).json({ success: false, message: "You don't have permission for this step. Ask the clinic owner." });
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const isId = (v) => mongoose.isValidObjectId(v);
const vetId = (ctx) => new mongoose.Types.ObjectId(String(ctx.userId));

// Signature: SVG path data only ("M10 20 L11 21 …"), so nothing else can be stored or rendered.
const cleanSignature = (v) => {
  const s = String(v || '').trim();
  if (s.length < 20 || s.length > 60000) return null;
  return /^[MLQCZmlqcz0-9.,\s-]+$/.test(s) ? s : null;
};

async function nextNumber(Model, ctx, prefix) {
  const year = new Date().getFullYear();
  const p = `${prefix}-${year}-`;
  const n = await Model.countDocuments({ vet: ctx.userId, number: { $regex: `^${p}` } });
  return `${p}${String(n + 1).padStart(4, '0')}`;
}

async function loadPatient(ctx, id) {
  if (!isId(id)) return null;
  return Patient.findOne({ _id: id, vet: ctx.userId }).select('client name').lean();
}

function buildLines(body) {
  const lines = (Array.isArray(body.lines) ? body.lines : []).slice(0, 60).map((l) => ({
    name: str(l?.name, 200),
    unitPrice: Math.max(0, Number(l?.unitPrice) || 0),
    quantity: Math.max(0, Number(l?.quantity ?? 1) || 0),
    productId: isId(l?.productId) ? l.productId : null,
  })).filter((l) => l.name);
  const discount = Math.max(0, Number(body.discount) || 0);
  const sub = lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0);
  return { lines, discount, total: Math.max(0, Math.round((sub - discount) * 100) / 100) };
}

// GET /practice/patients/:id/documents → { estimates, consents }
export const listDocuments = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    if (!isId(req.params.id)) return res.json({ success: true, data: { estimates: [], consents: [] } });
    if (!(await Patient.exists({ _id: req.params.id, vet: ctx.userId }))) return res.status(404).json({ success: false, message: 'Patient not found.' });
    const [estimates, consents] = await Promise.all([
      Estimate.find({ vet: ctx.userId, patient: req.params.id }).sort({ createdAt: -1 }).limit(50).lean(),
      ConsentForm.find({ vet: ctx.userId, patient: req.params.id }).sort({ signedAt: -1 }).limit(50).lean(),
    ]);
    res.json({ success: true, data: { estimates, consents } });
  } catch (error) {
    logger.error('List documents error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not load estimates and consents.' });
  }
};

// POST /practice/patients/:id/estimates  { title, lines:[{name,unitPrice,quantity,productId?}], discount, variancePct, validDays, notes }
export const createEstimate = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canDocs(ctx)) return deny(res);
  try {
    const p = await loadPatient(ctx, req.params.id);
    if (!p) return res.status(404).json({ success: false, message: 'Patient not found.' });
    const { lines, discount, total } = buildLines(req.body);
    if (!lines.length) return res.status(400).json({ success: false, message: 'Add at least one item with a price.' });
    const est = await Estimate.create({
      vet: ctx.userId, patient: p._id, client: p.client, number: await nextNumber(Estimate, ctx, 'EST'),
      title: str(req.body.title, 200) || undefined, lines, discount, total,
      variancePct: Math.min(100, Math.max(0, Number(req.body.variancePct) || 0)),
      validDays: Math.min(180, Math.max(1, Number(req.body.validDays) || 14)),
      notes: str(req.body.notes, 1000) || undefined, createdByName: ctx.actorName,
    });
    res.status(201).json({ success: true, data: est });
  } catch (error) {
    logger.error('Create estimate error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not save the estimate.' });
  }
};

// PUT /practice/estimates/:id  (only while draft)
export const updateEstimate = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canDocs(ctx)) return deny(res);
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Estimate not found.' });
    const est = await Estimate.findOne({ _id: req.params.id, vet: ctx.userId });
    if (!est) return res.status(404).json({ success: false, message: 'Estimate not found.' });
    if (est.status !== 'draft') return res.status(409).json({ success: false, message: 'This estimate was already approved or declined. Make a new one.' });
    const { lines, discount, total } = buildLines(req.body);
    if (!lines.length) return res.status(400).json({ success: false, message: 'Add at least one item with a price.' });
    Object.assign(est, {
      lines, discount, total, title: str(req.body.title, 200) || undefined,
      variancePct: Math.min(100, Math.max(0, Number(req.body.variancePct) || 0)),
      validDays: Math.min(180, Math.max(1, Number(req.body.validDays) || 14)),
      notes: str(req.body.notes, 1000) || undefined,
    });
    await est.save();
    res.json({ success: true, data: est });
  } catch (error) {
    logger.error('Update estimate error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not update the estimate.' });
  }
};

// POST /practice/estimates/:id/status  { action: 'approve'|'decline'|'billed', ownerName?, signatureSvg?, saleId? }
export const setEstimateStatus = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Estimate not found.' });
    const est = await Estimate.findOne({ _id: req.params.id, vet: ctx.userId });
    if (!est) return res.status(404).json({ success: false, message: 'Estimate not found.' });
    const action = req.body.action;
    if (action === 'billed') {
      // Called after the bill is saved; the sale must belong to this clinic.
      if (!isId(req.body.saleId)) return res.status(400).json({ success: false, message: 'Missing bill.' });
      const sale = await Sale.exists({ _id: req.body.saleId, owner: vetId(ctx) });
      if (!sale) return res.status(404).json({ success: false, message: 'Bill not found.' });
      est.status = 'billed'; est.convertedSale = req.body.saleId;
    } else {
      if (!canDocs(ctx)) return deny(res);
      if (est.status === 'billed') return res.status(409).json({ success: false, message: 'This estimate is already billed.' });
      if (action === 'approve') {
        const sig = cleanSignature(req.body.signatureSvg);
        const name = str(req.body.ownerName, 120);
        if (!name || !sig) return res.status(400).json({ success: false, message: "The owner's name and signature are needed." });
        Object.assign(est, { status: 'approved', approvedAt: new Date(), approvedByOwnerName: name, signatureSvg: sig, witnessName: ctx.actorName });
      } else if (action === 'decline') {
        est.status = 'declined';
      } else return res.status(400).json({ success: false, message: 'Unknown action.' });
    }
    await est.save();
    res.json({ success: true, data: est });
  } catch (error) {
    logger.error('Estimate status error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not update the estimate.' });
  }
};

// POST /practice/patients/:id/consents  { kind, title, procedure, body, estimateId?, ownerName, ownerPhone, signatureSvg }
export const createConsent = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canDocs(ctx)) return deny(res);
  try {
    const p = await loadPatient(ctx, req.params.id);
    if (!p) return res.status(404).json({ success: false, message: 'Patient not found.' });
    const sig = cleanSignature(req.body.signatureSvg);
    const ownerName = str(req.body.ownerName, 120);
    const body = str(req.body.body, 6000);
    const title = str(req.body.title, 200);
    if (!title || !body) return res.status(400).json({ success: false, message: 'The consent wording is missing.' });
    if (!ownerName || !sig) return res.status(400).json({ success: false, message: "The owner's name and signature are needed." });
    let estimate = null; let estimateText;
    if (isId(req.body.estimateId)) {
      const est = await Estimate.findOne({ _id: req.body.estimateId, vet: ctx.userId, patient: p._id }).lean();
      if (est) { estimate = est._id; estimateText = `${est.number}: ${est.total}${est.variancePct ? ` (up to ${est.variancePct}% more)` : ''}`; }
    }
    const kind = ['surgery', 'anaesthesia', 'hospitalisation', 'euthanasia', 'other'].includes(req.body.kind) ? req.body.kind : 'other';
    const doc = await ConsentForm.create({
      vet: ctx.userId, patient: p._id, client: p.client, number: await nextNumber(ConsentForm, ctx, 'CF'),
      kind, title, procedure: str(req.body.procedure, 500) || undefined, body, estimate, estimateText,
      ownerName, ownerPhone: str(req.body.ownerPhone, 40) || undefined, signatureSvg: sig, signedAt: new Date(), witnessName: ctx.actorName,
    });
    res.status(201).json({ success: true, data: doc });
  } catch (error) {
    logger.error('Create consent error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not save the consent form.' });
  }
};
