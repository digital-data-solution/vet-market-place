import mongoose from 'mongoose';

// An appointment the pet owner asked for from their follow-up link
// (/pet/<token>). Reception confirms it with a real time (which makes a diary
// booking) or declines it with a short reply. The owner sees the outcome on
// the same link.
const bookingRequestSchema = new mongoose.Schema({
  vet:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
  client:  { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  preferredDate: { type: Date, required: true },
  timeOfDay: { type: String, enum: ['morning', 'afternoon', 'evening', 'any'], default: 'any' },
  reason:  { type: String, trim: true, maxlength: 300, required: true },
  phone:   { type: String, trim: true, maxlength: 30, default: null },
  status:  { type: String, enum: ['open', 'accepted', 'declined', 'withdrawn'], default: 'open', index: true },
  appointment: { type: mongoose.Schema.Types.ObjectId, ref: 'Appointment', default: null },
  confirmedStart: { type: Date, default: null },
  reply:   { type: String, trim: true, maxlength: 300, default: null },
  handledByName: { type: String, trim: true, maxlength: 120, default: null },
  handledAt: { type: Date, default: null },
}, { timestamps: true });

bookingRequestSchema.index({ vet: 1, status: 1, createdAt: -1 });

export default mongoose.models.BookingRequest || mongoose.model('BookingRequest', bookingRequestSchema);
