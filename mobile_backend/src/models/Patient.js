import mongoose from 'mongoose';

// An animal under a vet's care — the core record the rest of the practice
// module (treatments, vaccinations, reminders) hangs off of. Free-tier
// patient count is enforced in practice.controller.js, not here.
const patientSchema = new mongoose.Schema({
  vet:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },

  name:    { type: String, required: true, trim: true, maxlength: 100 },
  species: { type: String, trim: true, maxlength: 60 }, // free text: dog, cat, rabbit, bird...
  breed:   { type: String, trim: true, maxlength: 100 },
  sex:     { type: String, enum: ['male', 'female', 'unknown'], default: 'unknown' },
  neutered: { type: Boolean, default: undefined }, // spayed / castrated
  dob:     { type: Date },
  weightKg:    { type: Number, min: 0 },
  color:       { type: String, trim: true, maxlength: 100 },
  microchipId: { type: String, trim: true, maxlength: 60 },
  photo:       { type: String, trim: true }, // Cloudinary URL, uploaded via existing /api/upload

  // Shown as a red alert on the patient card and printed on every prescription.
  allergies: { type: String, trim: true, maxlength: 500 },
  // Farm/poultry: the record can be a whole flock or herd, not one animal.
  isGroup:    { type: Boolean, default: false },
  groupCount: { type: Number, min: 0 },
  diet: { type: String, trim: true, maxlength: 300 },
  notes: { type: String, trim: true, maxlength: 1000 },

  // Problem list: the patient's ongoing and past conditions, so every visit
  // starts from the full picture (e.g. "Chronic otitis externa · since Mar 2026").
  problems: [{
    title:    { type: String, required: true, trim: true, maxlength: 200 },
    status:   { type: String, enum: ['active', 'chronic', 'resolved'], default: 'active' },
    since:    { type: Date, default: Date.now },
    resolvedAt: { type: Date, default: null },
    notes:    { type: String, trim: true, maxlength: 500 },
    addedByName: { type: String, trim: true, maxlength: 120 },
  }],
  // Vaccination / health certificates issued, kept so they can be reprinted
  // with the same number.
  certificates: [{
    kind:      { type: String, enum: ['vaccination', 'health'], required: true },
    number:    { type: String, required: true, trim: true, maxlength: 40 },
    issuedAt:  { type: Date, default: Date.now },
    issuedByName: { type: String, trim: true, maxlength: 120 },
    purpose:   { type: String, trim: true, maxlength: 60 },   // travel, sale, show, transport, boarding
    destination: { type: String, trim: true, maxlength: 200 },
    travelDate:  { type: Date },
    transport:   { type: String, trim: true, maxlength: 100 },
    validDays:   { type: Number, min: 1, max: 365 },
    findings:    { type: String, trim: true, maxlength: 1000 },
    notes:       { type: String, trim: true, maxlength: 1000 },
  }],

  // Who registered this record (owner or a staff member) — hospital-flow
  // attribution so it's clear which team member handled each step.
  createdByName: { type: String, trim: true, maxlength: 120, default: null },

  // Soft-delete flag so a vet can archive a patient without losing history,
  // and so archived patients don't count against the free-tier limit.
  // Owner follow-up link (xpressvetmarketplace.com/pet/<token>): read-only, revocable.
  shareToken:   { type: String, unique: true, sparse: true, select: false },
  shareEnabled: { type: Boolean, default: false },
  sharedAt:     { type: Date, default: null },
  shareViews:   { type: Number, default: 0 },
  shareLastViewedAt: { type: Date, default: null },
  isActive: { type: Boolean, default: true, index: true },
}, { timestamps: true });

patientSchema.index({ vet: 1, isActive: 1 });
patientSchema.index({ vet: 1, name: 'text' });

export default mongoose.model('Patient', patientSchema);
