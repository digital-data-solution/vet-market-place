import mongoose from 'mongoose';

// A credit note reverses an issued invoice (Sale). Issued invoices are never
// edited or deleted — required for Saudi ZATCA e-invoicing and good practice
// everywhere. Amounts are positive; reports subtract them.
const creditNoteSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  sale:  { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', required: true },
  saleInvoiceNo: { type: Number, default: null },
  invoiceNo:   { type: Number, default: null },  // same sequence as invoices
  invoiceUuid: { type: String, default: null },
  reason: { type: String, required: true, trim: true, maxlength: 300 },
  lines:  [{ _id: false, name: String, quantity: Number, unitPrice: Number, lineTotal: Number }],
  subtotal: { type: Number, required: true, min: 0 },
  discount: { type: Number, default: 0, min: 0 },
  tax: { name: String, rate: Number, amount: { type: Number, default: 0 }, inclusive: Boolean },
  total:    { type: Number, required: true, min: 0 },
  refunded: { type: Number, default: 0, min: 0 },   // money handed back (≤ what was paid)
  costTotal:{ type: Number, default: 0 },
  zatca: {
    qr: String, issuedAt: Date,
    icv: Number, hash: String, xml: { type: String, select: false },
    report: { status: { type: String, enum: ['PENDING', 'REPORTED', 'REJECTED', null], default: null }, at: Date, attempts: { type: Number, default: 0 }, warnings: [String], problems: [String], lastError: String },
  },
  staffName: { type: String, default: 'Owner' },
}, { timestamps: true });

creditNoteSchema.index({ owner: 1, createdAt: -1 });
creditNoteSchema.index({ sale: 1 }, { unique: true }); // one full credit note per invoice

export default mongoose.model('CreditNote', creditNoteSchema);
