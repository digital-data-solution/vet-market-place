import mongoose from 'mongoose';

// A treatment estimate the owner approves (signed) before work starts. Once the
// work is billed, convertedSale links the real bill.
const line = new mongoose.Schema({
  name:      { type: String, required: true, trim: true, maxlength: 200 },
  unitPrice: { type: Number, required: true, min: 0 },
  quantity:  { type: Number, default: 1, min: 0 },
  productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null }, // a stock item, so billing can take it off the shelf
}, { _id: false });

const estimateSchema = new mongoose.Schema({
  vet:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
  client:  { type: mongoose.Schema.Types.ObjectId, ref: 'Client' },
  number:  { type: String, required: true, trim: true },
  title:   { type: String, trim: true, maxlength: 200 },  // e.g. "Spay (ovariohysterectomy)"
  lines:   { type: [line], default: [] },
  discount: { type: Number, default: 0, min: 0 },
  total:    { type: Number, default: 0, min: 0 },
  // Final bill may differ; the owner is told up to how much more (%).
  variancePct: { type: Number, default: 0, min: 0, max: 100 },
  validDays: { type: Number, default: 14, min: 1, max: 180 },
  notes:   { type: String, trim: true, maxlength: 1000 },
  status:  { type: String, enum: ['draft', 'approved', 'declined', 'billed'], default: 'draft', index: true },
  approvedAt: { type: Date, default: null },
  approvedByOwnerName: { type: String, trim: true, maxlength: 120 },
  signatureSvg: { type: String, maxlength: 60000 }, // owner's drawn signature (SVG path data)
  witnessName: { type: String, trim: true, maxlength: 120 },
  convertedSale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', default: null },
  createdByName: { type: String, trim: true, maxlength: 120 },
}, { timestamps: true });
estimateSchema.index({ vet: 1, number: 1 });

export default mongoose.model('Estimate', estimateSchema);
