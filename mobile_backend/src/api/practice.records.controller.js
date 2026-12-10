// ─────────────────────────────────────────────────────────────────────────────
// Patient problem list and certificates (vaccination / health & travel).
// Problems: the vet (clinical) keeps them; everyone with records access reads
// them through GET /patients/:id. Certificates get a clinic-wide number so a
// reprint carries the same number as the original.
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import Patient from '../models/Patient.js';
import logger from '../lib/logger.js';
import { requireVet } from './practice.controller.js';

const str = (v, max) => String(v ?? '').trim().slice(0, max);
const badId = (res) => res.status(404).json({ success: false, message: 'Patient not found.' });

// POST /practice/patients/:id/problems  { title, status?, since?, notes? }
export const addProblem = async (req, res) => {
  const ctx = await requireVet(req, res, { perm: 'clinical' });
  if (!ctx) return;
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return badId(res);
    const title = str(req.body.title, 200);
    if (!title) return res.status(400).json({ success: false, message: 'Write the problem first.' });
    const status = ['active', 'chronic', 'resolved'].includes(req.body.status) ? req.body.status : 'active';
    const since = req.body.since && !Number.isNaN(Date.parse(req.body.since)) ? new Date(req.body.since) : new Date();
    const item = { title, status, since, notes: str(req.body.notes, 500) || undefined, addedByName: ctx.actorName, resolvedAt: status === 'resolved' ? new Date() : null };
    // Same title already active → don't duplicate (a diagnosis saved twice).
    const p = await Patient.findOne({ _id: req.params.id, vet: ctx.userId }).select('problems');
    if (!p) return badId(res);
    const dup = p.problems.find((x) => x.status !== 'resolved' && x.title.toLowerCase() === title.toLowerCase());
    if (dup) return res.json({ success: true, data: p.problems, duplicate: true });
    p.problems.push(item);
    await p.save();
    res.status(201).json({ success: true, data: p.problems });
  } catch (error) {
    logger.error('Add problem error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not add the problem.' });
  }
};

// PUT /practice/patients/:id/problems/:problemId  { title?, status?, notes? }
export const updateProblem = async (req, res) => {
  const ctx = await requireVet(req, res, { perm: 'clinical' });
  if (!ctx) return;
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.problemId)) return badId(res);
    const p = await Patient.findOne({ _id: req.params.id, vet: ctx.userId }).select('problems');
    if (!p) return badId(res);
    const it = p.problems.id(req.params.problemId);
    if (!it) return res.status(404).json({ success: false, message: 'Problem not found.' });
    if (req.body.title !== undefined) { const t = str(req.body.title, 200); if (t) it.title = t; }
    if (req.body.notes !== undefined) it.notes = str(req.body.notes, 500) || undefined;
    if (['active', 'chronic', 'resolved'].includes(req.body.status) && req.body.status !== it.status) {
      it.status = req.body.status;
      it.resolvedAt = req.body.status === 'resolved' ? new Date() : null;
    }
    await p.save();
    res.json({ success: true, data: p.problems });
  } catch (error) {
    logger.error('Update problem error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not update the problem.' });
  }
};

// DELETE /practice/patients/:id/problems/:problemId  (entered by mistake)
export const deleteProblem = async (req, res) => {
  const ctx = await requireVet(req, res, { perm: 'clinical' });
  if (!ctx) return;
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.problemId)) return badId(res);
    const r = await Patient.findOneAndUpdate(
      { _id: req.params.id, vet: ctx.userId },
      { $pull: { problems: { _id: req.params.problemId } } },
      { new: true, projection: { problems: 1 } },
    );
    if (!r) return badId(res);
    res.json({ success: true, data: r.problems });
  } catch (error) {
    logger.error('Delete problem error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not remove the problem.' });
  }
};

// POST /practice/patients/:id/certificates
//   { kind: 'vaccination'|'health', purpose?, destination?, travelDate?, transport?, validDays?, findings?, notes? }
// Numbers run per clinic and year: VC-2026-0001, HC-2026-0001.
export const issueCertificate = async (req, res) => {
  const ctx = await requireVet(req, res, { perm: 'clinical' });
  if (!ctx) return;
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return badId(res);
    const kind = req.body.kind === 'health' ? 'health' : req.body.kind === 'vaccination' ? 'vaccination' : null;
    if (!kind) return res.status(400).json({ success: false, message: 'Choose the kind of certificate.' });
    const exists = await Patient.exists({ _id: req.params.id, vet: ctx.userId });
    if (!exists) return badId(res);

    const year = new Date().getFullYear();
    const prefix = `${kind === 'health' ? 'HC' : 'VC'}-${year}-`;
    const [agg] = await Patient.aggregate([
      { $match: { vet: new mongoose.Types.ObjectId(String(ctx.userId)) } },
      { $unwind: '$certificates' },
      { $match: { 'certificates.number': { $regex: `^${prefix}` } } },
      { $count: 'n' },
    ]);
    const number = `${prefix}${String((agg?.n || 0) + 1).padStart(4, '0')}`;
    const travelDate = req.body.travelDate && !Number.isNaN(Date.parse(req.body.travelDate)) ? new Date(req.body.travelDate) : undefined;
    const validDays = Number(req.body.validDays);
    const cert = {
      kind, number, issuedAt: new Date(), issuedByName: ctx.actorName,
      purpose: str(req.body.purpose, 60) || undefined,
      destination: str(req.body.destination, 200) || undefined,
      travelDate,
      transport: str(req.body.transport, 100) || undefined,
      validDays: Number.isFinite(validDays) && validDays >= 1 && validDays <= 365 ? Math.round(validDays) : undefined,
      findings: str(req.body.findings, 1000) || undefined,
      notes: str(req.body.notes, 1000) || undefined,
    };
    const r = await Patient.findOneAndUpdate(
      { _id: req.params.id, vet: ctx.userId },
      { $push: { certificates: cert } },
      { new: true, projection: { certificates: 1 } },
    );
    res.status(201).json({ success: true, data: r.certificates[r.certificates.length - 1] });
  } catch (error) {
    logger.error('Issue certificate error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not issue the certificate.' });
  }
};
