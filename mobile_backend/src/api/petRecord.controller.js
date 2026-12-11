// PET RECORD LINK — the clinic shares a private, read-only link with the pet's
// owner (xpressvetmarketplace.com/pet/<token>). The owner sees visits, medicines,
// vaccines and what is due, lab results, upcoming appointments and the clinic's
// contact, with no login. The clinic can switch the link off at any time.
import crypto from 'crypto';
import Patient from '../models/Patient.js';
import { ownerUpdatesForPage } from './practice.ownerUpdates.controller.js';
import TreatmentRecord from '../models/TreatmentRecord.js';
import VaccinationRecord from '../models/VaccinationRecord.js';
import LabResult from '../models/LabResult.js';
import Appointment from '../models/Appointment.js';
import SurgeryRecord from '../models/SurgeryRecord.js';
import Sale from '../models/Sale.js';
import BookingRequest from '../models/BookingRequest.js';
import { requireVet } from './practice.controller.js';
import { businessIdentity } from './business.reports.controller.js';
import logger from '../lib/logger.js';

const SITE = process.env.PUBLIC_SITE_URL || 'https://xpressvetmarketplace.com';
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const newShareToken = () => crypto.randomBytes(18).toString('base64url');

// POST /api/v1/practice/patients/:id/share  → { url }
// Sharing the owner link is a front-desk or doctor step — not for lab-only staff.
function canShare(ctx, res) {
  const p = ctx.staff?.permissions || {};
  if (ctx.isOwner || p.reception || p.clinical) return true;
  res.status(403).json({ success: false, message: "You don't have permission for this step. Ask the clinic owner." });
  return false;
}

export const sharePatient = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (ctx && !canShare(ctx, res)) return;
  if (!ctx) return;
  try {
    const patient = await Patient.findOne({ _id: req.params.id, vet: ctx.userId }).select('+shareToken name');
    if (!patient) return res.status(404).json({ success: false, message: 'Patient not found.' });
    if (!patient.shareToken) patient.shareToken = newShareToken();
    patient.shareEnabled = true;
    patient.sharedAt = patient.sharedAt || new Date();
    await patient.save();
    res.json({ success: true, data: { url: `${SITE}/pet/${patient.shareToken}`, views: patient.shareViews || 0 } });
  } catch (error) {
    logger.error('sharePatient error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not create the link.' });
  }
};

// DELETE /api/v1/practice/patients/:id/share  → link stops working (a new one is made next time)
export const unsharePatient = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (ctx && !canShare(ctx, res)) return;
  if (!ctx) return;
  try {
    const r = await Patient.updateOne({ _id: req.params.id, vet: ctx.userId }, { $set: { shareEnabled: false }, $unset: { shareToken: 1 } });
    if (!r.matchedCount) return res.status(404).json({ success: false, message: 'Patient not found.' });
    res.json({ success: true });
  } catch (error) {
    logger.error('unsharePatient error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not switch the link off.' });
  }
};

// Only what an owner needs; internal notes, differentials and staff names stay private.
export function ownerView({ patient, clinic, treatments, vaccinations, labResults, appointments, surgeries, unpaid = [], requests = [], now = new Date() }) {
  const d = (x) => (x ? new Date(x).toISOString() : null);
  return {
    pet: {
      name: patient.name, species: patient.species || null, breed: patient.breed || null, sex: patient.sex || null,
      dob: d(patient.dob), weightKg: patient.weightKg ?? null, photo: patient.photo || null, allergies: patient.allergies || null,
      isGroup: !!patient.isGroup, groupCount: patient.groupCount ?? null,
    },
    clinic,
    visits: treatments.map((t) => ({
      date: d(t.date), reason: t.reason || null,
      diagnosis: t.diagnosis ? (t.diagnosisStatus === 'tentative' ? `${t.diagnosis} (tentative)` : t.diagnosis) : null,
      ownerInstructions: t.ownerInstructions || null, followUpDate: d(t.followUpDate), weightKg: t.weightKg ?? null,
      medicines: (t.prescriptions || []).filter((p) => p?.drug).map((p) => ({
        drug: p.drug, amount: p.amount ?? null, amountUnit: p.amountUnit || null, route: p.route || null,
        frequency: p.frequency || null, durationDays: p.durationDays ?? null, instructions: p.instructions || null,
      })),
    })),
    vaccinations: vaccinations.map((v) => ({ kind: v.kind || 'vaccination', name: v.vaccineName, dateGiven: d(v.dateGiven), nextDueDate: d(v.nextDueDate) })),
    dueSoon: vaccinations.filter((v) => v.nextDueDate && new Date(v.nextDueDate) >= new Date(now.getTime() - 30 * 86400000))
      .map((v) => ({ name: v.vaccineName, kind: v.kind || 'vaccination', dueDate: d(v.nextDueDate), overdue: new Date(v.nextDueDate) < now }))
      .sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate)),
    labResults: labResults.filter((l) => l.results || l.attachmentUrl).map((l) => ({
      testName: l.testName, date: d(l.performedAt || l.createdAt), results: l.results || null, referenceRange: l.referenceRange || null, attachmentUrl: /^https:\/\//i.test(l.attachmentUrl || '') ? l.attachmentUrl : null,
    })),
    surgeries: surgeries.map((s) => ({ date: d(s.date), category: s.category || null, procedure: s.procedure, followUpDate: d(s.followUpDate) })),
    appointments: appointments.map((a) => ({ start: d(a.start), reason: a.reason || null, type: a.type || null })),
    bills: unpaid.map((x) => ({ date: d(x.createdAt), total: x.total || 0, paid: x.amountPaid || 0, balance: Math.round(((x.total || 0) - (x.amountPaid || 0)) * 100) / 100 })),
    balance: Math.round(unpaid.reduce((t, x) => t + ((x.total || 0) - (x.amountPaid || 0)), 0) * 100) / 100,
    bookingRequests: requests.map((r) => ({ status: r.status, preferredDate: d(r.preferredDate), timeOfDay: r.timeOfDay, reason: r.reason, confirmedStart: d(r.confirmedStart), reply: r.reply || null, at: d(r.createdAt) })),
  };
}

// GET /api/v1/pet-record/:token  (public)
export const publicPetRecord = async (req, res) => {
  const token = String(req.params.token || '');
  if (!TOKEN_RE.test(token)) return res.status(404).json({ success: false, message: 'This link is not valid.' });
  try {
    const patient = await Patient.findOne({ shareToken: token, shareEnabled: true, isActive: { $ne: false } }).lean();
    if (!patient) return res.status(404).json({ success: false, message: 'This link is not valid or was switched off by the clinic.' });
    const vet = patient.vet;
    const now = new Date();
    const [treatments, vaccinations, labResults, appointments, surgeries, ident] = await Promise.all([
      TreatmentRecord.find({ patient: patient._id, vet, visitType: { $ne: 'Owner update (remote)' } }).sort({ date: -1 }).limit(50).lean(),
      VaccinationRecord.find({ patient: patient._id, vet }).sort({ dateGiven: -1 }).limit(100).lean(),
      LabResult.find({ patient: patient._id, vet }).sort({ performedAt: -1 }).limit(50).lean(),
      Appointment.find({ patient: patient._id, vet, start: { $gte: now }, status: { $nin: ['cancelled', 'no_show'] } }).sort({ start: 1 }).limit(10).lean(),
      SurgeryRecord.find({ patient: patient._id, vet }).sort({ date: -1 }).limit(30).lean(),
      businessIdentity(vet).catch(() => ({ business: {} })),
    ]);
    // Unpaid bills for this pet or its owner, and the owner's booking requests.
    const billOr = [{ patient: patient._id }]; if (patient.client) billOr.push({ client: patient.client });
    const [unpaid, requests, ownerUpdates] = await Promise.all([
      Sale.find({ owner: vet, creditNote: null, $or: billOr, $expr: { $gt: ['$total', '$amountPaid'] } })
        .select('createdAt total amountPaid').sort({ createdAt: -1 }).limit(20).lean().catch(() => []),
      BookingRequest.find({ patient: patient._id, createdAt: { $gte: new Date(now.getTime() - 60 * 86400000) } })
        .sort({ createdAt: -1 }).limit(5).lean().catch(() => []),
      ownerUpdatesForPage(patient._id),
    ]);
    const b = ident?.business || {};
    const clinic = { name: b.headerName || 'Your clinic', phone: b.phone || null, address: b.addressLine || null, logoUrl: b.logoUrl || null, paymentDetails: b.paymentDetails || null, currencySymbol: b.currencySymbol || '₦' };
    Patient.updateOne({ _id: patient._id }, { $inc: { shareViews: 1 }, $set: { shareLastViewedAt: now } }).catch(() => {});
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    res.json({ success: true, data: { ...ownerView({ patient, clinic, treatments, vaccinations, labResults, appointments, surgeries, unpaid, requests, now }), ownerUpdates } });
  } catch (error) {
    logger.error('publicPetRecord error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not load this record. Please try again.' });
  }
};


// GET /api/v1/pet-record/:token/manifest.webmanifest — public. The "app card"
// that lets an owner put this pet's page on their phone's home screen
// (Android "Install app" / "Add to Home screen"). Opens straight to the pet.
export const petRecordManifest = async (req, res) => {
  const token = String(req.params.token || '');
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(token)) return res.status(404).json({ success: false });
  try {
    const patient = await Patient.findOne({ shareToken: token, shareEnabled: true, isActive: { $ne: false } }).select('name').lean();
    if (!patient) return res.status(404).json({ success: false });
    const page = `${SITE}/pet/${token}`;
    const name = `${patient.name || 'My pet'} · Health record`;
    res.set('Content-Type', 'application/manifest+json; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(JSON.stringify({
      id: page, name, short_name: String(patient.name || 'My pet').slice(0, 12),
      description: 'Vaccines, visits, bills and bookings from your vet clinic.',
      start_url: page, scope: page, display: 'standalone', background_color: '#ffffff', theme_color: '#0F766E',
      icons: [
        { src: `${SITE}/icon-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: `${SITE}/icon-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: `${SITE}/icon-maskable-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }));
  } catch (e) {
    res.status(500).json({ success: false });
  }
};
