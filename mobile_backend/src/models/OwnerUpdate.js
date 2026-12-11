import mongoose from 'mongoose';

// "How is Rex doing?" — a note (and optional photo) the owner sends from their
// pet link. It goes to the clinic's inbox; it never changes the vet's record by
// itself. A vet/nurse reads it, can reply (owner sees the reply on the link)
// and can add it to the record as "owner reported".
const ownerUpdateSchema = new mongoose.Schema({
  vet:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
  client:  { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  overall: { type: String, enum: ['better', 'same', 'worse'], required: true },
  eating:  { type: String, enum: ['normal', 'less', 'not_eating', null], default: null },
  note:    { type: String, trim: true, maxlength: 1000 },
  photoUrl: { type: String, trim: true, default: null },
  status:  { type: String, enum: ['new', 'seen'], default: 'new', index: true },
  seenAt: Date, seenByName: { type: String, trim: true, maxlength: 120 },
  reply:  { type: String, trim: true, maxlength: 1000 },
  repliedAt: Date, repliedByName: { type: String, trim: true, maxlength: 120 },
  record: { type: mongoose.Schema.Types.ObjectId, ref: 'TreatmentRecord', default: null },
}, { timestamps: true });

ownerUpdateSchema.index({ vet: 1, status: 1, createdAt: -1 });

export default mongoose.models.OwnerUpdate || mongoose.model('OwnerUpdate', ownerUpdateSchema);
