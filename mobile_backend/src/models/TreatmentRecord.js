import mongoose from 'mongoose';

// A single visit/consultation in a patient's clinical history, laid out the
// way vets write a case: history → vitals → system exam → differentials /
// diagnosis → treatment + prescriptions → plan, owner instructions, follow-up.
// followUpDate (optional) drives the follow-up reminder in
// jobs/practiceReminders.js — vaccinations/deworming use VaccinationRecord.
// Input is cleaned by lib/clinicalRecord.js before it reaches this schema.

const vitalsSchema = new mongoose.Schema({
  temperatureC:       { type: Number },
  heartRate:          { type: Number }, // beats/min
  respiratoryRate:    { type: Number }, // breaths/min
  pulseQuality:       { type: String, trim: true, maxlength: 80 },
  mucousMembranes:    { type: String, trim: true, maxlength: 80 },
  crtSec:             { type: Number }, // capillary refill time, seconds
  hydration:          { type: String, trim: true, maxlength: 80 },
  lymphNodes:         { type: String, trim: true, maxlength: 200 },
  bodyConditionScore: { type: Number },
  bcsScale:           { type: Number, enum: [5, 9] },
  painScore:          { type: Number }, // 0–10
  attitude:           { type: String, trim: true, maxlength: 80 }, // BAR, QAR, dull…
}, { _id: false });

const systemExamSchema = new mongoose.Schema({
  system:  { type: String, trim: true, maxlength: 60, required: true }, // Ears, Eyes, Neuro…
  finding: { type: String, enum: ['normal', 'abnormal', 'not_examined'], default: 'abnormal' },
  notes:   { type: String, trim: true, maxlength: 1000 },
}, { _id: false });

const prescriptionSchema = new mongoose.Schema({
  drug:         { type: String, trim: true, maxlength: 120, required: true },
  formulation:  { type: String, trim: true, maxlength: 60 },  // tablet, injection, suspension…
  strength:     { type: Number },                             // e.g. 250
  strengthUnit: { type: String, trim: true, maxlength: 20 },  // mg/tab, mg/ml…
  doseMgPerKg:  { type: Number },
  doseMg:       { type: Number },  // calculated on the server
  amount:       { type: Number },  // calculated: ml / tabs per dose
  amountUnit:   { type: String, trim: true, maxlength: 20 },
  weightUsedKg: { type: Number },  // the weight the calculation used
  route:        { type: String, trim: true, maxlength: 40 },
  frequency:    { type: String, trim: true, maxlength: 60 },
  durationDays: { type: Number },
  quantity:     { type: String, trim: true, maxlength: 60 },  // quantity dispensed, e.g. "10 tabs"
  withdrawalMeatDays: { type: Number }, // food animals — from the product label
  withdrawalMilkDays: { type: Number },
  withdrawalEggDays:  { type: Number },
  instructions: { type: String, trim: true, maxlength: 300 },
}, { _id: false });

const attachmentSchema = new mongoose.Schema({
  url:   { type: String, trim: true, required: true },
  label: { type: String, trim: true, maxlength: 120 },
  kind:  { type: String, enum: ['image', 'video', 'document'], default: 'image' },
}, { _id: false });

const treatmentRecordSchema = new mongoose.Schema({
  vet:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
  client:  { type: mongoose.Schema.Types.ObjectId, ref: 'Client' }, // denormalised for fast client-history queries

  date: { type: Date, default: Date.now },
  reason:  { type: String, trim: true, maxlength: 300 },  // presenting complaint
  history: { type: String, trim: true, maxlength: 3000 }, // case history

  vitals:      { type: vitalsSchema, default: undefined },
  systemExams: { type: [systemExamSchema], default: undefined },

  differentials:   { type: [String], default: undefined },
  diagnosis:       { type: String, trim: true, maxlength: 500 },
  diagnosisStatus: { type: String, enum: ['tentative', 'confirmed'] },

  treatment:     { type: String, trim: true, maxlength: 2000 },
  prescriptions: { type: [prescriptionSchema], default: undefined },
  medications:   { type: String, trim: true, maxlength: 2000 }, // plain-text summary (older app versions)

  attachments: { type: [attachmentSchema], default: undefined }, // photos, X-rays, lab PDFs
  visitType:   { type: String, trim: true, maxlength: 60 },       // sick visit, vaccination, recheck…

  plan:              { type: String, trim: true, maxlength: 2000 },
  ownerInstructions: { type: String, trim: true, maxlength: 2000 },

  weightKg: { type: Number, min: 0 }, // weight at this visit
  notes:    { type: String, trim: true, maxlength: 3000 },

  followUpDate:           { type: Date, index: true },
  followUpReminderSentAt: { type: Date },
  whatsappRemindedAt:     { type: Date }, // vet sent a WhatsApp follow-up reminder by hand
  // Set by the app when a visit is recorded offline; makes the later sync
  // idempotent (a retried upload returns the same record, never a duplicate).
  clientRef: { type: String, trim: true, maxlength: 64 },
  createdByName: { type: String, trim: true, maxlength: 120, default: null }, // hospital-flow attribution
}, { timestamps: true });

treatmentRecordSchema.index({ vet: 1, patient: 1, date: -1 });
treatmentRecordSchema.index({ vet: 1, clientRef: 1 }, { unique: true, partialFilterExpression: { clientRef: { $type: 'string' } } });

export default mongoose.model('TreatmentRecord', treatmentRecordSchema);
