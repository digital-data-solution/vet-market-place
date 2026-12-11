import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

// ─────────────────────────────────────────────────────────────────────────────
// STAFF MEMBER — a sales rep / cashier / vet who works under a business owner.
//
// Reps are NOT platform (Supabase) accounts — the OWNER creates and fully
// controls them here. Two sign-in modes, both attribute every action to the
// person:
//   • Shared device: a short numeric PIN in the BusinessScreen switcher.
//   • Own phone: an individual username + password (StaffLoginScreen), which
//     mints a scoped token (see lib/staffToken.js) used on /business/* calls.
// Per-feature `permissions` scope what each person can do. This attribution +
// scoping is the accountability the owner relies on to deter theft.
// ─────────────────────────────────────────────────────────────────────────────
const permissionsSchema = new mongoose.Schema(
  {
    sell:            { type: Boolean, default: true },
    viewReports:     { type: Boolean, default: false },
    manageInventory: { type: Boolean, default: false },
    adjustStock:     { type: Boolean, default: false },
    manageStaff:     { type: Boolean, default: false },
    dispense:        { type: Boolean, default: false },

    // Practice Records / hospital-flow roles. A clinic assigns each person the
    // step they own — reception registers clients & patients, clinical staff
    // (vets) record diagnoses/treatments/vaccinations, lab staff upload results.
    // Every record they create is stamped with their name for accountability.
    reception:       { type: Boolean, default: false }, // register/edit clients & patients
    clinical:        { type: Boolean, default: false }, // treatments, vaccinations (the vet)
    lab:             { type: Boolean, default: false }, // upload lab results
    // Nursing care: weight & vitals before the doctor (triage), ward notes and
    // the ward treatment sheet. Given to whoever does that work in this clinic:
    // nurse, vet technician, attendant, front desk or the vet.
    nursing:         { type: Boolean, default: false },
  },
  { _id: false },
);

const staffSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    name: { type: String, required: true, trim: true, maxlength: 80 },
    role: { type: String, enum: ['rep', 'manager'], default: 'rep' },

    // Individual own-phone login (owner-created, owner-resettable). username is
    // globally unique so a staff member can log in without also naming their
    // shop. Both select:false so they never leave the server by accident.
    username:     { type: String, trim: true, lowercase: true, unique: true, sparse: true },
    passwordHash: { type: String, select: false, default: null },

    // Shared-device PIN. Optional now — a staff member may have a password, a
    // PIN, or both.
    pinHash: { type: String, select: false, default: null },

    permissions: { type: permissionsSchema, default: () => ({}) },

    // No-password trial link (xpressvetmarketplace.com/trial/<code>). A trial
    // "staff" acts as the OWNER of a throwaway demo business until it expires.
    trialCode:      { type: String, unique: true, sparse: true, select: false },
    trialExpiresAt: { type: Date, default: null },
    trialAsOwner:   { type: Boolean, default: false },
    // Trial usage tracking (so the team can see who is really trying it).
    trialOpens:         { type: Number, default: 0 },     // times the trial link was opened
    trialFirstOpenedAt: { type: Date, default: null },
    trialActiveDays:    { type: [String], default: [] },  // 'YYYY-MM-DD' (UTC) days with any activity
    trialLabel:         { type: String, default: null },  // who it was made for, e.g. "Dr Mamoun, Riyadh" (internal)

    // Shared demo clinic (xpressvetmarketplace.com/demo): which sample role this
    // login is (owner/reception/vet/lab/cashier), its country, and when the
    // clinic was last refilled with sample data (once per local day).
    demoRole:    { type: String, enum: ['owner', 'reception', 'nurse', 'vet', 'lab', 'cashier', null], default: null },
    demoCountry: { type: String, default: null },
    demoResetAt: { type: Date, default: null },

    isActive:     { type: Boolean, default: true },
    lastActiveAt: { type: Date, default: null },
  },
  { timestamps: true },
);

staffSchema.index({ owner: 1, isActive: 1 });

staffSchema.statics.hashPin      = function (pin)      { return bcrypt.hash(String(pin), 10); };
staffSchema.statics.hashPassword = function (password) { return bcrypt.hash(String(password), 10); };

staffSchema.methods.comparePin      = function (pin)      { return this.pinHash ? bcrypt.compare(String(pin), this.pinHash) : Promise.resolve(false); };
staffSchema.methods.comparePassword = function (password) { return this.passwordHash ? bcrypt.compare(String(password), this.passwordHash) : Promise.resolve(false); };

export default mongoose.model('StaffMember', staffSchema);
