import mongoose from 'mongoose';

// ─────────────────────────────────────────────────────────────────────────────
// HOSPITALIZATION — an inpatient stay (a "ward" admission). For clinics that keep
// animals for days: admit → daily care logs → discharge. Multi-tenant isolated by
// `vet` (the clinic owner). Each daily log and the admit/discharge is attributed
// to the staff member who did it (hospital-flow accountability).
// ─────────────────────────────────────────────────────────────────────────────
const dailyLogSchema = new mongoose.Schema(
  {
    at:          { type: Date, default: Date.now },
    note:        { type: String, trim: true, maxlength: 1000 }, // observations / care given
    temperature: { type: Number, min: 0 },      // °C
    weightKg:    { type: Number, min: 0 },
    medication:  { type: String, trim: true, maxlength: 300 },
    feeding:     { type: String, trim: true, maxlength: 300 },
    byName:      { type: String, trim: true, maxlength: 120, default: null }, // who logged it
  },
  { _id: true },
);

const hospitalizationSchema = new mongoose.Schema({
  vet:     { type: mongoose.Schema.Types.ObjectId, ref: 'User',    required: true, index: true },
  client:  { type: mongoose.Schema.Types.ObjectId, ref: 'Client',  required: true, index: true },
  patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },

  reason:      { type: String, trim: true, maxlength: 500 }, // why admitted
  ward:        { type: String, trim: true, maxlength: 80 },  // ward / cage / kennel no.
  admittedAt:  { type: Date, default: Date.now },
  status:      { type: String, enum: ['admitted', 'discharged'], default: 'admitted', index: true },
  dischargedAt:{ type: Date, default: null },
  dischargeSummary: { type: String, trim: true, maxlength: 1000, default: null },

  dailyLogs: { type: [dailyLogSchema], default: [] },

  // Optional running cost the clinic tracks for the stay (their own figure).
  // Treatment sheet: the doctor's orders and every dose given / skipped.
  orders: { type: [new mongoose.Schema({
    kind: { type: String, enum: ['medication', 'fluids', 'check', 'feeding', 'other'], default: 'medication' },
    name: { type: String, required: true, trim: true, maxlength: 160 },   // drug or task, e.g. "Amoxicillin 250 mg/tab"
    dose: { type: String, trim: true, maxlength: 80 },                     // e.g. "1 tab", "3.3 ml", "60 ml/h"
    route: { type: String, trim: true, maxlength: 40 },                    // PO, IV, SC, IM, topical…
    everyHours: { type: Number, min: 1, max: 48, default: null },          // null = once only
    prn: { type: Boolean, default: false },                                // as needed
    startAt: { type: Date, required: true },
    endAt: { type: Date, default: null },
    instructions: { type: String, trim: true, maxlength: 300 },
    orderedByName: { type: String, trim: true, maxlength: 120 },
    stoppedAt: { type: Date, default: null }, stoppedByName: { type: String, trim: true, maxlength: 120 },
  }, { _id: true, timestamps: true })], default: [] },
  doses: { type: [new mongoose.Schema({
    order: { type: mongoose.Schema.Types.ObjectId, required: true },
    dueAt: { type: Date, default: null },                                  // null for as-needed doses
    status: { type: String, enum: ['given', 'skipped'], default: 'given' },
    at: { type: Date, default: Date.now },
    note: { type: String, trim: true, maxlength: 300 },                    // reason skipped, amount actually given…
    byName: { type: String, trim: true, maxlength: 120 },
  }, { _id: true })], default: [] },
  estimatedCost: { type: Number, min: 0, default: null },

  createdByName:    { type: String, trim: true, maxlength: 120, default: null },
  dischargedByName: { type: String, trim: true, maxlength: 120, default: null },
}, { timestamps: true });

hospitalizationSchema.index({ vet: 1, status: 1, admittedAt: -1 });
hospitalizationSchema.index({ vet: 1, patient: 1, admittedAt: -1 });

export default mongoose.model('Hospitalization', hospitalizationSchema);
