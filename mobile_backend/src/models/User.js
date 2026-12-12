import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const mediaImageSchema = new mongoose.Schema(
  {
    url:      { type: String, required: true },
    publicId: { type: String, required: true },
  },
  { _id: false },
);

const userSchema = new mongoose.Schema({
  supabaseId: { type: String, unique: true, sparse: true },
  name:       { type: String, required: true },
  email:      { type: String, required: true, unique: true },
  password:   { type: String, required: true },
  role: {
    type:    String,
    enum:    ['pet_owner', 'vet', 'kennel_owner', 'shop_owner', 'admin'],
    default: 'pet_owner',
  },
  // Admin-dashboard access — independent of `role`, so a user can be e.g.
  // both a `vet` in the marketplace app and an admin of the dashboard.
  isAdmin: { type: Boolean, default: false },

  // Admin-dashboard TOTP 2FA — only ever meaningful when isAdmin is true,
  // but lives here (not a separate collection) for the same reason isAdmin
  // itself does: one owner account, one place for its admin-facing fields.
  // See services/twoFactor.service.js. select:false on the secret/backup
  // codes — never returned by a normal .find()/.findById(), only when
  // explicitly .select('+twoFactorSecret') for an actual verify.
  twoFactorEnabled:       { type: Boolean, default: false },
  twoFactorSecret:        { type: String, default: null, select: false },
  twoFactorPendingSecret: { type: String, default: null, select: false }, // set during setup, promoted to twoFactorSecret only on confirm
  twoFactorBackupCodes:   { type: [String], default: [], select: false }, // bcrypt-hashed, one-time use each

  // Contact + bio. Must be declared or Mongoose (strict mode) silently drops
  // them on $set — the reason phone edits never persisted before.
  phone: { type: String, default: null },
  bio:   { type: String, default: null },

  // Stamped the first time a user accepts the marketplace Seller Agreement
  // (selling pets/products). Kept for audit; per-listing acceptance is also
  // recorded on the Listing itself (riskAccepted).
  sellerAgreementAcceptedAt: { type: Date, default: null },

  // One-time Xpress Market launch/adoption email (marketingCampaigns.js).
  marketPromoSentAt: { type: Date, default: null },

  // Profile photo (single, managed by ProfileImageUploader)
  profileImage:     { type: String, default: null },
  profileImagePath: { type: String, default: null }, // Cloudinary publicId for overwrite

  // Gallery images (array, managed by MediaUploader)
  mediaImages: { type: [mediaImageSchema], default: [] },

  location: {
    type:        { type: String, default: 'Point' },
    coordinates: { type: [Number] },
  },
  subscription: {
    // 'user_premium' = current paid plan (₦1,500/mo)
    // 'user_monthly' = legacy alias kept for existing records
    plan:             { type: String, enum: ['user_premium', 'user_monthly', 'user_plus'], default: null },
    status:           { type: String, enum: ['active', 'pending', 'cancelled', 'expired', 'inactive'], default: 'inactive' },
    startDate:        Date,
    endDate:          Date,
    paymentReference: String,
    amount:           Number,

    // Grace window anchor — must be declared or Mongoose silently drops it on save
    paymentInitiatedAt: Date,

    // ── Auto-renew (opt-in) — same pattern as models/Subscription.js ────────
    authorizationCode:      { type: String, default: null },
    cardLast4:              { type: String, default: null },
    cardBrand:              { type: String, default: null },
    autoRenew:              { type: Boolean, default: false },
    autoRenewFailCount:     { type: Number, default: 0 },
    lastAutoRenewAttemptAt: { type: Date, default: null },
  },
  isVerified: { type: Boolean, default: false },
  vetDetails: {
    vcnNumber:      String,
    licenseExpiry:  Date,
    specialization: [String],
  },
  vetVerification: {
    status:     { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    documents:  { type: [String], default: [] },
    adminNotes: String,
    verifiedAt: Date,
  },
  kennelDetails: {
    cacNumber: String,
    capacity:  Number,
  },
  freeSearchUsed:         { type: Boolean, default: false },
  lastLoginAt:            { type: Date,    default: null },

  // Referral system
  referralCode:           { type: String, unique: true, sparse: true },
  referredBy:             { type: String, default: null },
  referralRewardsEarned:  { type: Number, default: 0 },
  referralRewardApplied:  { type: Boolean, default: false },

  // UTM attribution — captured at first registration / first sync
  utm: {
    source:   { type: String, default: null },
    campaign: { type: String, default: null },
    medium:   { type: String, default: null },
  },

  // Re-engagement email gate — tracks when last re-engagement email was sent
  reEngagementSentAt: { type: Date, default: null },

  // Marketing email preferences. Missing/undefined on existing docs reads as
  // false, so pre-existing users keep receiving marketing mail by default —
  // matches how it already worked before this field existed. Set true only
  // via the public unsubscribe link (see routes/email.routes.js).
  marketingOptOut: { type: Boolean, default: false },
  // One-time promo gates — each fires at most once per user, ever.
  walletPromoSentAt: { type: Date, default: null },

  // Expo push notification token (native iOS/Android only) — saved from the
  // device after permission granted.
  pushToken: { type: String, default: null },

  // Web push subscription (browser only). Expo's push relay rejects
  // type:"web" tokens outright (confirmed against the live API — only
  // apns/fcm/gcm are accepted), so web can't go through the same pushToken
  // path; it gets a real W3C Push API subscription instead, delivered
  // directly via services/pushNotification.service.js's sendWebPush using
  // our own VAPID key pair (web-push package — see WEB_PUSH_VAPID_PRIVATE_KEY).
  webPushSubscription: {
    endpoint: { type: String, default: null },
    keys: {
      p256dh: { type: String, default: null },
      auth:   { type: String, default: null },
    },
  },

  // Business Suite add-on (inventory + POS + staff/reps). Same one-off-extend
  // pattern as Professional.practiceAddon / featuredUntil — paid time stacks
  // from the later of (now, existing activeUntil). Free tier still works up to
  // BUSINESS_FREE_PRODUCT_LIMIT products with no reps — see business.controller.js.
  // Signed up through the Business Suite front door (/business-suite): sees only
  // the Business Suite — no marketplace, no vet registration.
  businessOnly: { type: Boolean, default: false },

  businessAddon: {
    activeUntil:          { type: Date, default: null },
    lastPaymentReference: { type: String, default: null },
    // Paid staff seats beyond the free BUSINESS_INCLUDED_SEATS. Extended by
    // activateBusinessSeats (per-seat billing). seatRefs guards idempotency so
    // the same Paystack reference is never counted twice.
    seatsPaid:            { type: Number, default: 0 },
    seatRefs:             { type: [String], default: [] },
  },
  // Set once when the account takes its one 30-day Business Suite free trial
  // (self-serve button or /business-suite sign-up). Never cleared: one trial per account.
  businessTrialUsedAt: { type: Date, default: null },

  // One-time "try the Business Suite" promo email gate — fires at most once.
  businessPromoSentAt: { type: Date, default: null },

  // Set by jobs/mediaCleanup.js when a lapsed member is warned that their extra
  // gallery photos will be removed. Cleared when they renew / drop back within
  // limit, so a future lapse warns again. Guarantees notice before any deletion.
  mediaCleanupWarnedAt: { type: Date, default: null },

  // Enterprise hold — a big "whale" whose usage outgrew their plan. When active,
  // the app blocks NEW records (reads still work, so no data is lost) until they
  // move to an Enterprise plan. Set by admin (admin.grants) after usage flags
  // them or if they under-declared their size, forcing a pricing conversation.
  enterpriseHold: {
    active: { type: Boolean, default: false },
    reason: { type: String, default: null },
    setAt:  { type: Date, default: null },
  },

  // Plan tier (config/plans.js): governs usage caps (patients/products/seats) so
  // the app scales from a solo vet to a hospital and prices by size. Set by admin
  // after payment (proposal/invoice) or by tier checkout. Falls back to legacy
  // add-ons for backward compatibility. tier 'free' when unset.
  plan: {
    tier:                 { type: String, default: 'free' },
    activeUntil:          { type: Date, default: null },
    lastPaymentReference: { type: String, default: null },
  },

  // Per-account module access ("what this business can use"). Set by admin when
  // provisioning an enterprise (see config/entitlements.js + admin.grants). When
  // `provisioned` is false/absent the app behaves exactly as before — every
  // role-appropriate module is on — so nobody is locked out by this field's
  // mere existence. `modules` is a free-form map of { moduleKey: Boolean }.
  entitlements: {
    provisioned: { type: Boolean, default: false },
    modules:     { type: Map, of: Boolean, default: undefined },
    note:        { type: String, default: null }, // free-text label e.g. "Saudi pilot"
    setAt:       { type: Date, default: null },
  },

  // Negotiated / custom price shown to this account instead of the standard tier
  // price — lets a rep close a deal at any figure (boss can drop the price).
  // Display-only; billing still happens off-platform or via the tier flow.
  customPricing: {
    active:   { type: Boolean, default: false },
    label:    { type: String, default: null }, // e.g. "Enterprise (Saudi pilot)"
    amount:   { type: Number, default: null },
    currency: { type: String, default: null }, // e.g. "SAR", "USD", "NGN"
    period:   { type: String, default: null }, // e.g. "month", "year", "one-off"
    note:     { type: String, default: null },
  },

  // Owner's quick-unlock PIN (self-service, set/changed in Settings). Separate
  // from the Supabase password used to log in — this is a convenience gate for
  // the owner on a shared device, mirroring StaffMember.pinHash. select:false so
  // it never leaves the server.
  ownerPinHash: { type: String, select: false, default: null },
}, { timestamps: true });

userSchema.index({ supabaseId: 1 }, { unique: true, sparse: true });
userSchema.index({ location: '2dsphere' });

userSchema.pre('save', async function () {
  if (!this.isModified('password')) return;
  if (this.password === 'supabase_managed') return;
  this.password = await bcrypt.hash(this.password, 12);
});

userSchema.pre('save', async function () {
  if (this.referralCode) return;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code, exists;
  do {
    code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    exists = await this.constructor.exists({ referralCode: code });
  } while (exists);
  this.referralCode = code;
});

userSchema.methods.comparePassword = async function (password) {
  return await bcrypt.compare(password, this.password);
};

export default mongoose.model('User', userSchema);