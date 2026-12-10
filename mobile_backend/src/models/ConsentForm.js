import mongoose from 'mongoose';

// Signed owner consent (surgery, anaesthesia, hospitalisation, euthanasia…).
// Kept as a record: never edited after signing.
const consentSchema = new mongoose.Schema({
  vet:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
  client:  { type: mongoose.Schema.Types.ObjectId, ref: 'Client' },
  number:  { type: String, required: true, trim: true },
  kind:    { type: String, enum: ['surgery', 'anaesthesia', 'hospitalisation', 'euthanasia', 'other'], default: 'surgery' },
  title:   { type: String, required: true, trim: true, maxlength: 200 },
  procedure: { type: String, trim: true, maxlength: 500 },
  body:    { type: String, required: true, trim: true, maxlength: 6000 }, // the exact wording the owner agreed to
  estimate: { type: mongoose.Schema.Types.ObjectId, ref: 'Estimate', default: null },
  estimateText: { type: String, trim: true, maxlength: 200 },
  ownerName:  { type: String, required: true, trim: true, maxlength: 120 },
  ownerPhone: { type: String, trim: true, maxlength: 40 },
  signatureSvg: { type: String, required: true, maxlength: 60000 },
  signedAt: { type: Date, default: Date.now },
  witnessName: { type: String, trim: true, maxlength: 120 },
}, { timestamps: true });

export default mongoose.model('ConsentForm', consentSchema);
