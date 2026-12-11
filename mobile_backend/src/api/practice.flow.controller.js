// ─────────────────────────────────────────────────────────────────────────────
// Patient flow board + lab requests — the clinic floor in one screen.
//
//   Reception checks an animal in (booked or walk-in)      → waiting
//   The doctor takes the case                              → in_consult
//   The doctor orders tests (lab request)                  → at_lab
//   The lab enters results → doctor gets "results ready"   → back to in_consult
//   Admitted                                               → in_ward
//   Doctor finishes                                        → ready_to_pay
//   Reception takes payment / closes the visit             → done
//
// Who may move a card: reception and doctors (and the owner). Lab staff never
// move cards; entering a result is their signal. Every move is logged with the
// person's name, like every other record in Practice Records.
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import Appointment from '../models/Appointment.js';
import Patient from '../models/Patient.js';
import LabResult from '../models/LabResult.js';
import logger from '../lib/logger.js';
import { requireVet } from './practice.controller.js';

export const FLOW_STAGES = ['waiting', 'in_consult', 'at_lab', 'in_ward', 'ready_to_pay', 'done'];
const ACTIVE = ['waiting', 'in_consult', 'at_lab', 'in_ward', 'ready_to_pay'];
const HOUR = 3600000;

const perms = (ctx) => ctx.staff?.permissions || {};
const canMove = (ctx) => ctx.isOwner || perms(ctx).reception || perms(ctx).clinical;
const isDoctor = (ctx) => ctx.isOwner || perms(ctx).clinical;
const canTriage = (ctx) => ctx.isOwner || perms(ctx).nursing || perms(ctx).clinical;
const isLab = (ctx) => ctx.isOwner || perms(ctx).lab || perms(ctx).clinical;
const deny = (res) => res.status(403).json({ success: false, message: "You don't have permission for this step. Ask the clinic owner." });

const range = (q) => {
  const from = q.from ? new Date(q.from) : new Date(Date.now() - 12 * HOUR);
  const to = q.to ? new Date(q.to) : new Date(Date.now() + 12 * HOUR);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to - from > 3 * 24 * HOUR || to <= from) return null;
  return { from, to };
};

// GET /practice/flow?from=&to=   (from/to = the clinic's "today" in local time)
// Active cards whatever their date (an animal can stay in the ward overnight),
// cards finished within the range, and today's bookings not yet checked in.
export const getFlowBoard = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    const r = range(req.query);
    if (!r) return res.status(400).json({ success: false, message: 'Pick a day.' });
    const [active, finished, expected] = await Promise.all([
      Appointment.find({ vet: ctx.userId, flowStage: { $in: ACTIVE } }).sort({ priority: -1, checkedInAt: 1 }).populate('patient', 'name species breed allergies').lean(),
      Appointment.find({ vet: ctx.userId, flowStage: 'done', stageAt: { $gte: r.from, $lt: r.to } }).sort({ stageAt: -1 }).limit(60).populate('patient', 'name species').lean(),
      Appointment.find({ vet: ctx.userId, flowStage: null, start: { $gte: r.from, $lt: r.to }, status: { $nin: ['cancelled', 'no_show', 'done'] } }).sort({ start: 1 }).populate('patient', 'name species').lean(),
    ]);
    // Lab state per patient on the board: tests waiting, results not yet seen.
    const pids = [...new Set(active.map((a) => String(a.patient?._id || '')).filter(Boolean))].map((id) => new mongoose.Types.ObjectId(id));
    const labs = pids.length ? await LabResult.find({ vet: ctx.userId, patient: { $in: pids }, requestedAt: { $ne: null }, $or: [{ status: 'pending' }, { resultAt: { $ne: null }, seenAt: null }] })
      .select('patient status testName resultAt seenAt urgent').lean() : [];
    const labBy = {};
    for (const l of labs) {
      const k = String(l.patient); labBy[k] = labBy[k] || { waiting: 0, ready: 0 };
      if (l.status === 'pending') labBy[k].waiting += 1; else labBy[k].ready += 1;
    }
    const withLab = (a) => ({ ...a, lab: labBy[String(a.patient?._id || '')] || { waiting: 0, ready: 0 } });
    res.json({ success: true, data: { active: active.map(withLab), finished, expected, now: new Date() } });
  } catch (error) {
    logger.error('getFlowBoard error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load the board.' });
  }
};

// POST /practice/flow/check-in  { appointmentId } | { patientId, reason, priority }
// Booked visit → checked in; or a walk-in creates its own visit on the spot.
export const checkIn = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canMove(ctx)) return deny(res);
  try {
    const now = new Date();
    const priority = req.body.priority === 'urgent' ? 'urgent' : 'normal';
    const log = { stage: 'waiting', at: now, by: ctx.actorName };
    let appt;
    if (req.body.appointmentId) {
      if (!mongoose.isValidObjectId(req.body.appointmentId)) return res.status(404).json({ success: false, message: 'Appointment not found.' });
      appt = await Appointment.findOneAndUpdate(
        { _id: req.body.appointmentId, vet: ctx.userId, flowStage: null },
        { $set: { flowStage: 'waiting', stageAt: now, checkedInAt: now, priority, status: 'arrived' }, $push: { flowLog: log } },
        { new: true },
      );
      if (!appt) return res.status(404).json({ success: false, message: 'Appointment not found or already checked in.' });
    } else {
      if (!mongoose.isValidObjectId(req.body.patientId)) return res.status(400).json({ success: false, message: 'Pick the patient.' });
      const p = await Patient.findOne({ _id: req.body.patientId, vet: ctx.userId }).populate('client', 'name phone').lean();
      if (!p) return res.status(404).json({ success: false, message: 'Patient not found.' });
      const already = await Appointment.findOne({ vet: ctx.userId, patient: p._id, flowStage: { $in: ACTIVE } }).lean();
      if (already) return res.status(409).json({ success: false, message: `${p.name} is already on the board.` });
      appt = await Appointment.create({
        vet: ctx.userId, patient: p._id, client: p.client?._id || null, name: p.client?.name, phone: p.client?.phone, petName: p.name,
        start: now, walkIn: true, status: 'arrived', type: 'consultation',
        reason: String(req.body.reason || '').trim().slice(0, 300) || undefined,
        flowStage: 'waiting', stageAt: now, checkedInAt: now, priority, flowLog: [log], createdByName: ctx.actorName,
      });
    }
    res.status(201).json({ success: true, data: appt });
  } catch (error) {
    logger.error('checkIn error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to check in.' });
  }
};

// POST /practice/flow/:id/stage  { stage, priority? }
export const setFlowStage = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canMove(ctx)) return deny(res);
  try {
    const stage = req.body.stage;
    if (!FLOW_STAGES.includes(stage)) return res.status(400).json({ success: false, message: 'Unknown stage.' });
    // Clinical moves belong to the doctor; reception checks in and closes visits.
    if (['in_consult', 'at_lab', 'in_ward'].includes(stage) && !isDoctor(ctx)) return deny(res);
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Not found.' });
    const now = new Date();
    const set = { flowStage: stage, stageAt: now };
    if (stage === 'in_consult') set.seenByName = ctx.actorName;
    if (stage === 'done') set.status = 'done';
    if (req.body.priority === 'urgent' || req.body.priority === 'normal') set.priority = req.body.priority;
    const appt = await Appointment.findOneAndUpdate(
      { _id: req.params.id, vet: ctx.userId, flowStage: { $ne: null } },
      { $set: set, $push: { flowLog: { stage, at: now, by: ctx.actorName } } },
      { new: true },
    );
    if (!appt) return res.status(404).json({ success: false, message: 'This visit is not on the board.' });
    res.json({ success: true, data: appt });
  } catch (error) {
    logger.error('setFlowStage error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to move the card.' });
  }
};

// POST /practice/patients/:patientId/lab-requests  { tests: [..], sampleType?, notes?, urgent? }
// The doctor orders one or more tests; each waits in the lab queue.
export const requestLabs = async (req, res) => {
  const ctx = await requireVet(req, res, { perm: 'clinical' });
  if (!ctx) return;
  try {
    if (!mongoose.isValidObjectId(req.params.patientId)) return res.status(404).json({ success: false, message: 'Patient not found.' });
    const p = await Patient.findOne({ _id: req.params.patientId, vet: ctx.userId }).select('client').lean();
    if (!p) return res.status(404).json({ success: false, message: 'Patient not found.' });
    const tests = (Array.isArray(req.body.tests) ? req.body.tests : [req.body.tests])
      .map((t) => String(t || '').trim().slice(0, 200)).filter(Boolean).slice(0, 15);
    if (!tests.length) return res.status(400).json({ success: false, message: 'Pick at least one test.' });
    const now = new Date();
    const docs = await LabResult.insertMany(tests.map((testName) => ({
      vet: ctx.userId, patient: p._id, client: p.client || undefined, testName, status: 'pending',
      sampleType: String((req.body.samples && typeof req.body.samples === 'object' && req.body.samples[testName]) || req.body.sampleType || '').trim().slice(0, 100) || undefined,
      notes: String(req.body.notes || '').trim().slice(0, 1000) || undefined,
      urgent: !!req.body.urgent, requestedAt: now, requestedByName: ctx.actorName, createdByName: ctx.actorName, performedAt: now,
    })));
    // Move the patient's board card to "at the lab" if it's on the board.
    await Appointment.updateOne(
      { vet: ctx.userId, patient: p._id, flowStage: { $in: ['waiting', 'in_consult'] } },
      { $set: { flowStage: 'at_lab', stageAt: now }, $push: { flowLog: { stage: 'at_lab', at: now, by: ctx.actorName } } },
    );
    res.status(201).json({ success: true, data: docs });
  } catch (error) {
    logger.error('requestLabs error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to send the lab request.' });
  }
};

// GET /practice/lab-queue — tests waiting for a result, urgent first, oldest first.
export const labQueue = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!isLab(ctx)) return deny(res);
  try {
    const items = await LabResult.find({ vet: ctx.userId, status: 'pending', requestedAt: { $ne: null } })
      .sort({ urgent: -1, requestedAt: 1 }).limit(200)
      .populate('patient', 'name species breed').populate('client', 'name').lean();
    res.json({ success: true, data: items });
  } catch (error) {
    logger.error('labQueue error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load the lab queue.' });
  }
};

// GET /practice/lab-alerts — results entered for requested tests, not yet opened by a doctor.
export const labAlerts = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    if (!isDoctor(ctx)) return res.json({ success: true, data: [] });
    const items = await LabResult.find({ vet: ctx.userId, requestedAt: { $ne: null }, resultAt: { $ne: null }, seenAt: null })
      .sort({ resultAt: -1 }).limit(100).populate('patient', 'name species').lean();
    res.json({ success: true, data: items });
  } catch (error) {
    logger.error('labAlerts error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load lab alerts.' });
  }
};

// POST /practice/patients/:patientId/lab-seen — the doctor opened the results.
export const markLabsSeen = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    if (!isDoctor(ctx) || !mongoose.isValidObjectId(req.params.patientId)) return res.json({ success: true, data: { updated: 0 } });
    const r = await LabResult.updateMany(
      { vet: ctx.userId, patient: req.params.patientId, resultAt: { $ne: null }, seenAt: null },
      { $set: { seenAt: new Date() } },
    );
    res.json({ success: true, data: { updated: r.modifiedCount || 0 } });
  } catch (error) {
    logger.error('markLabsSeen error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed.' });
  }
};

// ── Triage: weight + vital signs before the doctor ──────────────────────────
// Who takes them is the clinic's choice: front desk, a nurse/vet tech (the
// 'triage' permission) or the doctor. Stored on the patient's flow-board card;
// the doctor's new visit record pre-fills from it.
const num = (v, min, max) => { if (v === '' || v == null) return undefined; const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : NaN; };
const TRIAGE_NUMS = { weightKg: [0, 3000], temperatureC: [25, 46], heartRate: [5, 400], respiratoryRate: [1, 200], crtSec: [0, 10], painScore: [0, 10], bodyConditionScore: [1, 9] };

// POST /practice/flow/:id/triage { weightKg, temperatureC, heartRate, respiratoryRate, mucousMembranes, crtSec, painScore, bodyConditionScore, bcsScale, attitude, notes }
export const saveTriage = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canTriage(ctx)) return deny(res);
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Card not found.' });
  try {
    const t = {};
    for (const [k, [min, max]] of Object.entries(TRIAGE_NUMS)) {
      const v = num(req.body?.[k], min, max);
      if (Number.isNaN(v)) return res.status(400).json({ success: false, message: `Check the ${k.replace(/([A-Z])/g, ' $1').toLowerCase()} value.` });
      if (v !== undefined) t[k] = v;
    }
    if ([5, 9].includes(Number(req.body?.bcsScale))) t.bcsScale = Number(req.body.bcsScale);
    for (const k of ['mucousMembranes', 'attitude', 'notes']) { const v = String(req.body?.[k] || '').trim(); if (v) t[k] = v.slice(0, k === 'notes' ? 500 : 80); }
    if (!Object.keys(t).length) return res.status(400).json({ success: false, message: 'Enter at least the weight or one vital sign.' });
    t.byName = ctx.actorName; t.at = new Date();
    const appt = await Appointment.findOneAndUpdate(
      { _id: req.params.id, vet: ctx.userId, flowStage: { $in: ACTIVE } },
      { $set: { triage: t, ...(req.body?.urgent === true ? { priority: 'urgent' } : {}) }, $push: { flowLog: { stage: 'triage', at: t.at, by: ctx.actorName } } },
      { new: true },
    ).populate('patient', 'name species breed allergies').lean();
    if (!appt) return res.status(404).json({ success: false, message: 'This patient is not on the board any more.' });
    if (t.weightKg && appt.patient?._id) await Patient.updateOne({ _id: appt.patient._id, vet: ctx.userId }, { $set: { weightKg: t.weightKg } });
    res.json({ success: true, data: appt });
  } catch (error) {
    logger.error('saveTriage error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not save the vitals.' });
  }
};

// GET /practice/patients/:patientId/triage — today's triage (last 18 h) for the doctor's visit form.
export const getTriage = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!mongoose.isValidObjectId(req.params.patientId)) return res.json({ success: true, data: null });
  try {
    if (!(await Patient.exists({ _id: req.params.patientId, vet: ctx.userId }))) return res.status(404).json({ success: false, message: 'Patient not found.' });
    const a = await Appointment.findOne({ vet: ctx.userId, patient: req.params.patientId, 'triage.at': { $gte: new Date(Date.now() - 18 * HOUR) } })
      .sort({ 'triage.at': -1 }).select('triage').lean();
    res.json({ success: true, data: a?.triage || null });
  } catch (error) {
    logger.error('getTriage error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not load the vitals.' });
  }
};
