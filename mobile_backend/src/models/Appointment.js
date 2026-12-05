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
}, { timestamps: true });

appointmentSchema.index({ vet: 1, start: 1 });

export default mongoose.model('Appointment', appointmentSchema);
