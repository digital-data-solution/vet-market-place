import mongoose from 'mongoose';

// ─────────────────────────────────────────────────────────────────────────────
// SALE — one point-of-sale transaction (a receipt). Recording a sale decrements
// each line item's stock (via a StockMovement) so inventory stays live, and is
// stamped with the staff member who made it for per-rep tracking.
// ─────────────────────────────────────────────────────────────────────────────
const saleItemSchema = new mongoose.Schema(
  {
    product:     { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName: { type: String, required: true }, // snapshot
    quantity:    { type: Number, required: true, min: 1 },
    unitPrice:   { type: Number, required: true, min: 0 },
    unitCost:    { type: Number, default: 0 },      // snapshot for profit reporting
    lineTotal:   { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

// Non-stock lines (consultation, procedures, call-out fee) — vet invoices.
const serviceItemSchema = new mongoose.Schema(
  {
    name:      { type: String, required: true, trim: true, maxlength: 140 },
    quantity:  { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true, min: 0 },
    lineTotal: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

// Each money-in event, so a bill can be paid in parts (deposit, balance).
const paymentSchema = new mongoose.Schema(
  {
    amount: { type: Number, required: true, min: 0 },
    method: { type: String, enum: ['cash', 'transfer', 'card', 'wallet', 'credit'], default: 'cash' },
    at:     { type: Date, default: Date.now },
    staffName: { type: String, default: 'Owner' },
    note:   { type: String, trim: true, maxlength: 200, default: null },
  },
  { _id: false },
);

const saleSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    items:    { type: [saleItemSchema], default: [] }, // stock items (may be empty on a services-only invoice)
    serviceItems: { type: [serviceItemSchema], default: undefined },
    // Vet invoices link back to the clinical record.
    patient:   { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', default: null, index: true },
    client:    { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
    treatment: { type: mongoose.Schema.Types.ObjectId, ref: 'TreatmentRecord', default: null },
    payments:  { type: [paymentSchema], default: undefined },
    subtotal: { type: Number, required: true, min: 0 }, // sum of line totals, before discount
    discount: { type: Number, default: 0, min: 0 },
    // Tax snapshot at sale time (from the business's own tax settings). `amount`
    // is the tax charged; `inclusive` records whether it was already inside the
    // line prices. `total` is what the customer actually pays (tax-inclusive).
    // Tax collected is NOT profit — reporting subtracts `tax.amount` from profit.
    tax: {
      name:      { type: String, default: null }, // VAT | GST | Sales Tax | Zakat...
      rate:      { type: Number, default: 0 },     // percent applied
      amount:    { type: Number, default: 0 },     // currency amount of tax on this sale
      inclusive: { type: Boolean, default: false },
    },
    total:    { type: Number, required: true, min: 0 }, // grand total the customer pays
    costTotal:{ type: Number, default: 0 }, // sum of unitCost*qty — for profit
    amountPaid: { type: Number, default: 0, min: 0 },

    paymentMethod: {
      type: String,
      enum: ['cash', 'transfer', 'card', 'wallet', 'credit'],
      default: 'cash',
    },

    // Light CRM — capture the customer if the shop wants to.
    customerName:  { type: String, trim: true, default: null },
    customerPhone: { type: String, trim: true, default: null },

    // Attribution — who rang it up. null == the owner sold directly.
    staff:     { type: mongoose.Schema.Types.ObjectId, ref: 'StaffMember', default: null },
    staffName: { type: String, default: 'Owner' },

    note: { type: String, trim: true, default: null },

    // Saudi ZATCA e-invoicing (only when the business switched it on).
    invoiceNo:   { type: Number, default: null },   // sequential per business
    invoiceUuid: { type: String, default: null },
    zatca: {
      qr:       { type: String, default: null },    // base64 TLV (phase 1)
      issuedAt: { type: Date, default: null },
      // Phase 2: signed UBL XML reported to ZATCA
      icv:  { type: Number, default: null },
      hash: { type: String, default: null },
      xml:  { type: String, default: null, select: false },
      report: {
        status: { type: String, enum: ['PENDING', 'REPORTED', 'REJECTED', null], default: null },
        at: Date, attempts: { type: Number, default: 0 }, warnings: [String], problems: [String], lastError: String,
      },
    },
    creditNote: { type: mongoose.Schema.Types.ObjectId, ref: 'CreditNote', default: null }, // set when reversed
  },
  { timestamps: true },
);

saleSchema.index({ owner: 1, createdAt: -1 });
saleSchema.index({ owner: 1, staff: 1, createdAt: -1 });
saleSchema.index({ owner: 1, customerPhone: 1 });

export default mongoose.model('Sale', saleSchema);
