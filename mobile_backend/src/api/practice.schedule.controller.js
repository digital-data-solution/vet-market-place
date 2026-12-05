// ─────────────────────────────────────────────────────────────────────────────
// Practice diary + reminders.
//   • Appointments: clinic visits, walk-ins, house calls, farm visits.
//   • Reminders: what's due (vaccines, deworming, flea/tick, follow-ups,
//     medicine courses ending) with the owner's phone, so the vet can send a
//     WhatsApp message in one tap. No paid SMS/WhatsApp provider needed — the
//     message goes from the vet's own WhatsApp, which owners trust more.
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import Appointment from '../models/Appointment.js';
import Patient from '../models/Patient.js';
import Client from '../models/Client.js';
import TreatmentRecord from '../models/TreatmentRecord.js';
import VaccinationRecord from '../models/VaccinationRecord.js';
import logger from '../lib/logger.js';
import { requireVet } from './practice.controller.js';

const DAY = 86400000;
const TYPES = ['consultation', 'vaccination', 'recheck', 'surgery', 'grooming', 'house_call', 'farm_visit', 'other'];
const STATUSES = ['booked', 'confirmed', 'arrived', 'done', 'no_show', 'cancelled'];

const str = (v, n) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, n));
const num = (v) => { if (v === '' || v === null || v === undefined) return undefined; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : undefined; };

export function cleanAppointment(b) {
  const out = {};
  if (b.start !== undefined) { const d = new Date(b.start); if (!Number.isNaN(d.getTime())) out.start = d; }
  if (b.durationMin !== undefined) { const n = parseInt(b.durationMin, 10); if (n >= 5 && n <= 600) out.durationMin = n; }
  if (b.type !== undefined && TYPES.includes(b.type)) out.type = b.type;
  if (b.status !== undefined && STATUSES.includes(b.status)) out.status = b.status;
  for (const [k, n] of [['name', 120], ['phone', 30], ['petName', 100], ['reason', 300], ['address', 300], ['notes', 1000]]) {
    const v = str(b[k], n); if (v !== undefined) out[k] = v;
  }
  for (const k of ['distanceKm', 'callOutFee']) { const v = num(b[k]); if (v !== undefined) out[k] = v; }
  if (b.walkIn !== undefined) out.walkIn = !!b.walkIn;
  return out;
}

async function linkPatient(vetId, body, out) {
  if (body.patientId) {
    if (!mongoose.isValidObjectId(body.patientId)) return 'Patient not found.';
    const p = await Patient.findOne({ _id: body.patientId, vet: vetId }).populate('client', 'name phone').lean();
    if (!p) return 'Patient not found.';
    out.patient = p._id; out.client = p.client?._id || null;
    out.petName = out.petName || p.name;
    out.name = out.name || p.client?.name; out.phone = out.phone || p.client?.phone;
  }
  return null;
}

// GET /appointments?from=&to=  (defaults: today)
export const listAppointments = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    const from = req.query.from ? new Date(req.query.from) : new Date(new Date().setHours(0, 0, 0, 0));
    const to = req.query.to ? new Date(req.query.to) : new Date(from.getTime() + DAY);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to - from > 62 * DAY) {
      return res.status(400).json({ success: false, message: 'Pick a date range of up to two months.' });
    }
    const [appts, followUps] = await Promise.all([
      Appointment.find({ vet: ctx.userId, start: { $gte: from, $lt: to } }).sort({ start: 1 }).populate('patient', 'name species').lean(),
      // Follow-ups due in the range show in the diary too, so nothing is missed.
      TreatmentRecord.find({ vet: ctx.userId, followUpDate: { $gte: from, $lt: to } })
        .select('followUpDate reason patient client').populate('patient', 'name species').populate('client', 'name phone').lean(),
    ]);
    res.json({ success: true, data: { appointments: appts, followUps } });
  } catch (error) {
    logger.error('List appointments error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load the diary.' });
  }
};

export const createAppointment = async (req, res) => {
  const ctx = await requireVet(req, res, { perm: 'reception' });
  if (!ctx) return;
  try {
    const doc = cleanAppointment(req.body);
    if (!doc.start) return res.status(400).json({ success: false, message: 'Pick a date and time.' });
    const err = await linkPatient(ctx.userId, req.body, doc);
    if (err) return res.status(404).json({ success: false, message: err });
    if (!doc.name && !doc.patient) return res.status(400).json({ success: false, message: 'Enter the owner’s name or pick a patient.' });
    const appt = await Appointment.create({ vet: ctx.userId, ...doc, createdByName: ctx.actorName });
    res.status(201).json({ success: true, data: appt });
  } catch (error) {
    logger.error('Create appointment error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to book.' });
  }
};

export const updateAppointment = async (req, res) => {
  const ctx = await requireVet(req, res, { perm: 'reception' });
  if (!ctx) return;
  try {
    const set = cleanAppointment(req.body);
    const err = await linkPatient(ctx.userId, req.body, set);
    if (err) return res.status(404).json({ success: false, message: err });
    const appt = await Appointment.findOneAndUpdate({ _id: req.params.id, vet: ctx.userId }, { $set: set }, { new: true, runValidators: true });
    if (!appt) return res.status(404).json({ success: false, message: 'Appointment not found.' });
    res.json({ success: true, data: appt });
  } catch (error) {
    logger.error('Update appointment error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to update the appointment.' });
  }
};

export const deleteAppointment = async (req, res) => {
  const ctx = await requireVet(req, res, { perm: 'reception' });
  if (!ctx) return;
  try {
    const r = await Appointment.deleteOne({ _id: req.params.id, vet: ctx.userId });
    if (!r.deletedCount) return res.status(404).json({ success: false, message: 'Appointment not found.' });
    res.json({ success: true, message: 'Appointment deleted.' });
  } catch (error) {
    logger.error('Delete appointment error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to delete.' });
  }
};

// ── Reminders ────────────────────────────────────────────────────────────────
const KIND_LABEL = { vaccination: 'vaccination', deworming: 'deworming', ectoparasite: 'flea/tick treatment' };

/** Medicine course end = visit date + longest prescription duration. Pure. */
export function courseEndDate(visit) {
  const days = Math.max(0, ...(visit.prescriptions || []).map((p) => Number(p.durationDays) || 0));
  if (!days || !visit.date) return null;
  return new Date(new Date(visit.date).getTime() + days * DAY);
}

// GET /reminders?days=7 — due within N days plus anything up to 30 days overdue.
export const listReminders = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    const days = Math.min(60, Math.max(1, parseInt(req.query.days, 10) || 7));
    const now = new Date();
    const from = new Date(now.getTime() - 30 * DAY);
    const to = new Date(now.getTime() + days * DAY);
    const [vax, fus, courses] = await Promise.all([
      VaccinationRecord.find({ vet: ctx.userId, nextDueDate: { $gte: from, $lte: to } })
        .populate('patient', 'name species isActive').populate('client', 'name phone').lean(),
      TreatmentRecord.find({ vet: ctx.userId, followUpDate: { $gte: from, $lte: to } })
        .select('followUpDate reason diagnosis patient client whatsappRemindedAt')
        .populate('patient', 'name species isActive').populate('client', 'name phone').lean(),
      TreatmentRecord.find({ vet: ctx.userId, date: { $gte: new Date(now.getTime() - 120 * DAY) }, 'prescriptions.0': { $exists: true } })
        .select('date prescriptions patient client').populate('patient', 'name species isActive').populate('client', 'name phone').lean(),
    ]);
    const items = [];
    for (const v of vax) {
      if (v.patient?.isActive === false) continue;
      items.push({ id: String(v._id), kind: v.kind || 'vaccination', what: `${v.vaccineName} ${KIND_LABEL[v.kind || 'vaccination']}`,
        due: v.nextDueDate, patient: v.patient?.name, species: v.patient?.species, patientId: v.patient?._id,
        client: v.client?.name, phone: v.client?.phone, remindedAt: v.whatsappRemindedAt || null });
    }
    for (const f of fus) {
      if (f.patient?.isActive === false) continue;
      items.push({ id: String(f._id), kind: 'followup', what: f.reason ? `re-check (${f.reason})` : 're-check visit',
        due: f.followUpDate, patient: f.patient?.name, species: f.patient?.species, patientId: f.patient?._id,
        client: f.client?.name, phone: f.client?.phone, remindedAt: f.whatsappRemindedAt || null });
    }
    for (const c of courses) {
      const end = courseEndDate(c);
      if (!end || end < from || end > to || c.patient?.isActive === false) continue;
      items.push({ id: `course-${c._id}`, kind: 'course_end', what: 'end of medicine course — check how the patient is doing',
        due: end, patient: c.patient?.name, species: c.patient?.species, patientId: c.patient?._id,
        client: c.client?.name, phone: c.client?.phone, remindedAt: null });
    }
    items.sort((a, b) => new Date(a.due) - new Date(b.due));
    res.json({ success: true, data: items.map((i) => ({ ...i, overdue: new Date(i.due) < new Date(now.toDateString()) })) });
  } catch (error) {
    logger.error('List reminders error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load reminders.' });
  }
};

// POST /reminders/mark { kind, id } — the vet sent it on WhatsApp.
export const markReminder = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  try {
    const { kind, id } = req.body || {};
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, message: 'Unknown reminder.' });
    const Model = kind === 'followup' ? TreatmentRecord : ['vaccination', 'deworming', 'ectoparasite'].includes(kind) ? VaccinationRecord : null;
    if (!Model) return res.status(400).json({ success: false, message: 'Unknown reminder.' });
    const r = await Model.updateOne({ _id: id, vet: ctx.userId }, { $set: { whatsappRemindedAt: new Date() } });
    if (!r.matchedCount) return res.status(404).json({ success: false, message: 'Reminder not found.' });
    res.json({ success: true });
  } catch (error) {
    logger.error('Mark reminder error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to update.' });
  }
};

export { Client }; // keep model registered for populate('client')
