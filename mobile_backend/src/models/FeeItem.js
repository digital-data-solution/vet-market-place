import mongoose from 'mongoose';

// A clinic's own price list for services that aren't stock: consultation,
// procedures, call-out fees, boarding per day… Used to build visit invoices.
const feeItemSchema = new mongoose.Schema({
  owner:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name:     { type: String, required: true, trim: true, maxlength: 140 },
  category: { type: String, trim: true, maxlength: 60, default: 'Consultation' },
  price:    { type: Number, required: true, min: 0 },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

feeItemSchema.index({ owner: 1, isActive: 1, category: 1 });

export default mongoose.model('FeeItem', feeItemSchema);
