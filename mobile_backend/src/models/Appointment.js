import mongoose from 'mongoose';

// A booking in the clinic diary: clinic visit, house call or farm visit.
// Patient/client are optional so a walk-in or a new caller can be booked
// before they have a record.
const appointmentSchema = new mongoose.Schema({
  vet:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', default: null },
  client:  { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  name:    { type: String, trim: true, maxlength: 120 },  // owner / farm name when no client record
  phone:   { type: String, trim: true, maxlength: 30 },
  petName: { type: String, trim: true, maxlength: 100 },

  start:       { type: Date, required: true, index: true },
  durationMin: { type: Number, min: 5, max: 600, default: 30 },
  type: { type: String, enum: ['consultation', 'vaccination', 'recheck', 'surgery', 'grooming', 'house_call', 'farm_visit', 'other'], default: 'consultation' },
  reason:  { type: String, trim: true, maxlength: 300 },
  // House calls / farm visits
  address:     { type: String, trim: true, maxlength: 300 },
  distanceKm:  { type: Number, min: 0 },
  callOutFee:  { type: Number, min: 0 },

  status: { type: String, enum: ['booked', 'confirmed', 'arrived', 'done', 'no_show', 'cancelled'], default: 'booked', index: true },
  walkIn: { type: Boolean, default: false },
  notes:  { type: String, trim: true, maxlength: 1000 },
  createdByName: { type: String, trim: true, maxlength: 120, default: null },

  // Patient flow board (today's clinic floor). Null until the animal is
  // checked in; then it moves waiting → in_consult → at_lab → in_ward →
  // ready_to_pay → done. stageAt drives the "waiting 25 min" timer.
  flowStage:   { type: String, enum: ['waiting', 'in_consult', 'at_lab', 'in_ward', 'ready_to_pay', 'done'], default: null, index: true },
  priority:    { type: String, enum: ['normal', 'urgent'], default: 'normal' },
  checkedInAt: { type: Date, default: null },
  stageAt:     { type: Date, default: null },
  seenByName:  { type: String, trim: true, maxlength: 120, default: null }, // doctor who took the case
  // Triage: weight + vital signs taken before the doctor (front desk, nurse or
  // the doctor). Pre-fills the doctor's visit record for this patient.
  triage: {
    type: new mongoose.Schema({
      weightKg: Number, temperatureC: Number, heartRate: Number, respiratoryRate: Number,
      mucousMembranes: { type: String, trim: true, maxlength: 80 }, crtSec: Number,
      painScore: Number, bodyConditionScore: Number, bcsScale: { type: Number, enum: [5, 9] },
      attitude: { type: String, trim: true, maxlength: 80 },
      notes: { type: String, trim: true, maxlength: 500 },
      byName: { type: String, trim: true, maxlength: 120 }, at: Date,
    }, { _id: false }),
    default: undefined,
  },
  flowLog: { type: [{ _id: false, stage: String, at: Date, by: String }], default: undefined },
}, { timestamps: true });

appointmentSchema.index({ vet: 1, start: 1 });
appointmentSchema.index({ vet: 1, flowStage: 1, stageAt: -1 });

export default mongoose.model('Appointment', appointmentSchema);
