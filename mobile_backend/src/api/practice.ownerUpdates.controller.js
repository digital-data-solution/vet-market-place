// Owner updates — "How is <pet> doing?" from the owner's pet link (public, by
// unguessable share token), and the clinic inbox that reads and answers them.
// Confidential: the owner only ever reaches their own pet; staff only their
// own clinic (vet: ctx.userId on every query).
import mongoose from 'mongoose';
import Patient from '../models/Patient.js';
import OwnerUpdate from '../models/OwnerUpdate.js';
import TreatmentRecord from '../models/TreatmentRecord.js';
import { requireVet } from './practice.controller.js';
import { uploadClinicalFile } from '../lib/cloudinaryUpload.js';
import logger from '../lib/logger.js';

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const OVERALL = ['better', 'same', 'worse'];
const EATING = ['normal', 'less', 'not_eating'];
const clean = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const perms = (ctx) => ctx.staff?.permissions || {};
// Clinical information: owner, doctors and nursing staff (not lab-only or till-only).
const canRead = (ctx) => ctx.isOwner || perms(ctx).clinical || perms(ctx).nursing;
const actorName = (ctx) => ctx.actorName || ctx.staff?.name || 'Owner';
// Real image bytes only (JPEG, PNG, WebP), whatever the browser claims.
const isImage = (b) => b && b.length > 12 && ((b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
  || (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP'));

// POST /api/v1/pet-record/:token/updates (public, multipart: overall, eating, note, photo?)
export const postOwnerUpdate = async (req, res) => {
  const token = String(req.params.token || '');
  if (!TOKEN_RE.test(token)) return res.status(404).json({ success: false, message: 'This link is not valid.' });
  try {
    const patient = await Patient.findOne({ shareToken: token, shareEnabled: true, isActive: { $ne: false } }).select('vet client').lean();
    if (!patient) return res.status(404).json({ success: false, message: 'This link is not valid or was switched off by the clinic.' });
    const overall = OVERALL.includes(req.body.overall) ? req.body.overall : null;
    if (!overall) return res.status(400).json({ success: false, message: 'Please choose how your pet is doing.' });
    const eating = EATING.includes(req.body.eating) ? req.body.eating : null;
    const note = clean(req.body.note, 1000);
    const today = await OwnerUpdate.countDocuments({ patient: patient._id, createdAt: { $gte: new Date(Date.now() - 86400000) } });
    if (today >= 5) return res.status(429).json({ success: false, message: 'The clinic has your updates for today. If it is urgent, please call or message the clinic.' });
    let photoUrl = null;
    if (req.file) {
      if (!isImage(req.file.buffer)) return res.status(400).json({ success: false, message: 'Only photos (JPG, PNG or WebP) can be sent.' });
      const up = await uploadClinicalFile(req.file.buffer, { folder: `owner-updates/${patient.vet}`, mimetype: 'image/jpeg', originalName: 'photo.jpg' });
      photoUrl = up.url;
    }
    const u = await OwnerUpdate.create({ vet: patient.vet, patient: patient._id, client: patient.client || null, overall, eating, note: note || undefined, photoUrl });
    res.status(201).json({ success: true, data: { _id: u._id, overall, eating, note, photoUrl, createdAt: u.createdAt } });
  } catch (error) {
    logger.error('postOwnerUpdate error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not send your update. Please try again.' });
  }
};

// For the owner's own page: their last updates and the clinic's replies.
export const ownerUpdatesForPage = (patientId) => OwnerUpdate.find({ patient: patientId, createdAt: { $gte: new Date(Date.now() - 60 * 86400000) } })
  .select('overall eating note photoUrl status reply repliedAt createdAt').sort({ createdAt: -1 }).limit(10).lean().catch(() => []);

// GET /practice/owner-updates?status=new|all
export const listOwnerUpdates = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canRead(ctx)) return res.status(403).json({ success: false, message: "You don't have permission to read owner updates. Ask the clinic owner." });
  try {
    const q = { vet: ctx.userId };
    if (req.query.status === 'all') q.createdAt = { $gte: new Date(Date.now() - 60 * 86400000) }; else q.status = 'new';
    const [items, newCount] = await Promise.all([
      OwnerUpdate.find(q).sort({ createdAt: -1 }).limit(200).populate('patient', 'name species breed').populate('client', 'name phone').lean(),
      OwnerUpdate.countDocuments({ vet: ctx.userId, status: 'new' }),
    ]);
    res.json({ success: true, data: items, newCount });
  } catch (error) {
    logger.error('listOwnerUpdates error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not load owner updates.' });
  }
};

// POST /practice/owner-updates/:id { reply?, addToRecord? } — marks it seen.
export const handleOwnerUpdate = async (req, res) => {
  const ctx = await requireVet(req, res);
  if (!ctx) return;
  if (!canRead(ctx)) return res.status(403).json({ success: false, message: "You don't have permission for this step. Ask the clinic owner." });
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Update not found.' });
  try {
    const u = await OwnerUpdate.findOne({ _id: req.params.id, vet: ctx.userId });
    if (!u) return res.status(404).json({ success: false, message: 'Update not found.' });
    const name = actorName(ctx);
    if (u.status !== 'seen') { u.status = 'seen'; u.seenAt = new Date(); u.seenByName = name; }
    const reply = clean(req.body.reply, 1000);
    if (reply) { u.reply = reply; u.repliedAt = new Date(); u.repliedByName = name; }
    if (req.body.addToRecord === true && !u.record) {
      const words = { better: 'better', same: 'about the same', worse: 'worse' }[u.overall];
      const eat = { normal: 'eating normally', less: 'eating less', not_eating: 'not eating' }[u.eating];
      const history = `Owner reported (from the pet link): ${words}${eat ? `, ${eat}` : ''}.${u.note ? ` "${u.note}"` : ''}${reply ? `\nClinic reply (${name}): ${reply}` : ''}`;
      const rec = await TreatmentRecord.create({ vet: ctx.userId, patient: u.patient, client: u.client || undefined, date: u.createdAt,
        visitType: 'Owner update (remote)', history, attachments: u.photoUrl ? [{ url: u.photoUrl, kind: 'image', label: 'Owner photo' }] : undefined });
      u.record = rec._id;
    }
    await u.save();
    res.json({ success: true, data: u });
  } catch (error) {
    logger.error('handleOwnerUpdate error', { error: error.message });
    res.status(500).json({ success: false, message: 'Could not save.' });
  }
};
