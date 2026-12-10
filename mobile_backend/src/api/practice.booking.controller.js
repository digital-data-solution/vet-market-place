// OWNER BOOKING REQUESTS — the owner asks for an appointment from their pet's
// follow-up link; reception confirms (creates the diary booking) or declines.
import mongoose from 'mongoose';
import Patient from '../models/Patient.js';
import Appointment from '../models/Appointment.js';
import BookingRequest from '../models/BookingRequest.js';
import { requireVet } from './practice.controller.js';
import logger from '../lib/logger.js';

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TIMES = ['morning', 'afternoon', 'evening', 'any'];
const TYPES = ['consultation', 'vaccination', 'recheck', 'surgery', 'grooming', 'house_call', 'farm_visit', 'other'];
const perms = (ctx) => ctx.staff?.permissions || {};
const canBook = (ctx) => ctx.isOwner || perms(ctx).reception || perms(ctx).clinical;
const deny = (res) => res.status(403).json({ success: false, message: "You don't have permission for this step. Ask the clinic owner." });
const clean = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

// POST /api/v1/pet-record/:token/booking-request  (public)
export const requestBooking = async (req, res) => {
  const token = String(req.params.token || '');
  if (!TOKEN_RE.test(token)) return res.status(404).json({ success: false, message: 'This link is not valid.' });
  try {
    const patient = await Patient.findOne({ shareToken: token, shareEnabled: true, isActive: { $ne: false } }).select('_id vet client').lean();
    if (!patient) return res.status(404).json({ success: false, message: 'This link is not valid or was switched off by the clinic.' });
    const reason = clean(req.body?.reason, 300);
    if (reason.length < 3) return res.status(400).json({ success: false, message: 'Please say what the visit is for.' });
    const day = new Date(String(req.body?.preferredDate || ''));
    const today = new Date(); today.setHours(0, 0, 0, 0);
    if (Number.isNaN(day.getTime()) || day < new Date(today.getTime() - 86400000) || day > new Date(today.getTime() + 90 * 86400000)) {
      return res.status(400).json({ success: false, message: 'Please pick a day within the next 3 months.' });
    }
    const timeOfDay = TIMES.includes(req.body?.timeOfDay) ? req.body.timeOfDay : 'any';
    const phone = clean(req.body?.phone, 30).replace(/[^0-9+ ()-]/g, '') || null;
    const open = await BookingRequest.countDocuments({ patient: patient._id, status: 'open' });
    if (open >= 2) return res.status(429).json({ success: false, message: 'The clinic already has your request. They will reply here soon.' });
    const r = await BookingRequest.create({ vet: patient.vet, patient: patient._id, client: patient.client || null, preferredDate: day, timeOfDay, reason, phone });
    res.status(201).json({ success: true, data: { _id: r._id, status: r.status, preferredDate: r.preferredDate, timeOfDay, reason } });
  } catch (error) {
    logger.error('requestBooking error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not send your request. Please try again.' });
  }
};

// GET /practice/booking-requests?status=open|all
export const listBookingRequests = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canBook(ctx)) return res.json({ success: true, data: [], open: 0 });
  try {
    const q = { vet: ctx.userId };
    if (req.query.status !== 'all') q.status = 'open';
    else q.createdAt = { $gte: new Date(Date.now() - 30 * 86400000) };
    const [items, open] = await Promise.all([
      BookingRequest.find(q).sort({ status: 1, preferredDate: 1, createdAt: 1 }).limit(200)
        .populate('patient', 'name species breed').populate('client', 'name phone').lean(),
      BookingRequest.countDocuments({ vet: ctx.userId, status: 'open' }),
    ]);
    res.json({ success: true, data: items, open });
  } catch (error) {
    logger.error('listBookingRequests error', { error: error.message });
    res.status(500).json({ success: false, message: 'Failed to load booking requests.' });
  }
};

// POST /practice/booking-requests/:id  { action: 'accept', start, durationMin, type } | { action: 'decline', reply }
export const handleBookingRequest = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canBook(ctx)) return deny(res);
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Request not found.' });
  try {
    const r = await BookingRequest.findOne({ _id: req.params.id, vet: ctx.userId });
    if (!r) return res.status(404).json({ success: false, message: 'Request not found.' });
    if (r.status !== 'open') return res.status(409).json({ success: false, message: 'This request was already handled.' });
    const action = req.body?.action;
    const reply = clean(req.body?.reply, 300) || null;
    if (action === 'accept') {
      const start = new Date(String(req.body?.start || ''));
      if (Number.isNaN(start.getTime()) || start < new Date(Date.now() - 3600000)) return res.status(400).json({ success: false, message: 'Pick a date and time that is not in the past.' });
      const durationMin = Math.min(600, Math.max(5, Number(req.body?.durationMin) || 30));
      const type = TYPES.includes(req.body?.type) ? req.body.type : 'consultation';
      const patient = await Patient.findOne({ _id: r.patient, vet: ctx.userId }).select('name client').populate('client', 'name phone').lean();
      const appt = await Appointment.create({
        vet: ctx.userId, patient: r.patient, client: r.client, start, durationMin, type, reason: r.reason,
        name: patient?.client?.name || undefined, phone: r.phone || patient?.client?.phone || undefined, petName: patient?.name || undefined,
        status: 'confirmed', notes: 'Booked by the owner from their pet link', createdByName: ctx.actorName,
      });
      Object.assign(r, { status: 'accepted', appointment: appt._id, confirmedStart: start, reply, handledByName: ctx.actorName, handledAt: new Date() });
    } else if (action === 'decline') {
      Object.assign(r, { status: 'declined', reply: reply || 'The clinic could not fit this request. Please message the clinic.', handledByName: ctx.actorName, handledAt: new Date() });
    } else return res.status(400).json({ success: false, message: 'Unknown action.' });
    await r.save();
    res.json({ success: true, data: r });
  } catch (error) {
    logger.error('handleBookingRequest error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not update the request.' });
  }
};
