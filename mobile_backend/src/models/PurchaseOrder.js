import mongoose from 'mongoose';

// A supplier order (PO-2026-0001): made from the reorder list, sent to the
// supplier, shown as "on order" so nobody orders twice, then received into
// stock (each line restocks the product, with lot + expiry for tracked items).
const lineSchema = new mongoose.Schema({
  product:  { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
  name:     { type: String, required: true, trim: true, maxlength: 140 },
  unit:     { type: String, trim: true, maxlength: 30 },
  quantity: { type: Number, required: true, min: 1 },
  unitCost: { type: Number, default: 0, min: 0 },
  receivedQty: { type: Number, default: 0, min: 0 },
}, { _id: false });

const purchaseOrderSchema = new mongoose.Schema({
  owner:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  number:   { type: String, required: true, trim: true },
  supplier: { type: String, trim: true, maxlength: 120, default: null },
  lines:    { type: [lineSchema], default: [] },
  note:     { type: String, trim: true, maxlength: 500 },
  status:   { type: String, enum: ['ordered', 'received', 'cancelled'], default: 'ordered', index: true },
  createdByName:  { type: String, trim: true, maxlength: 120 },
  receivedAt:     { type: Date, default: null },
  receivedByName: { type: String, trim: true, maxlength: 120 },
}, { timestamps: true });

purchaseOrderSchema.index({ owner: 1, status: 1, createdAt: -1 });

export default mongoose.models.PurchaseOrder || mongoose.model('PurchaseOrder', purchaseOrderSchema);
