// ─────────────────────────────────────────────────────────────────────────────
// Admin "Grant Subscription" — gives the RIGHT kind of free time per role.
//
// There are three separate things a person can be paying for, read by
// different code (see memory/subscription-gates):
//   • Pet owners       → user.subscription (Premium viewer plan)
//   • Professionals    → a doc in the `subscriptions` collection (basic /
//                        starter / pro) — read by enforceSubscription
//   • Business Suite   → user.plan.tier (+ user.businessAddon) — read by the
//                        Practice Records / product / staff caps
// The old button always wrote user.subscription, which does nothing for a vet.
// ─────────────────────────────────────────────────────────────────────────────
import { TIER_ORDER } from '../config/plans.js';

export const PRO_PLANS = ['basic', 'starter', 'pro'];
export const OWNER_PLANS = ['user_premium', 'user_plus', 'user_monthly'];
export const SUITE_TIERS = TIER_ORDER.filter((t) => t !== 'free'); // starter, clinic, hospital, enterprise
const DAY_MS = 86400000;

const extend = (existing, days, now) => {
  const base = existing && new Date(existing) > now ? new Date(existing) : now;
  return new Date(base.getTime() + days * DAY_MS);
};

/**
 * Validate the request and work out what to write. Pure — no database.
 * @returns {{ error?: string, kind?: 'owner'|'professional', days?: number, plan?: string|null, suiteTier?: string|null }}
 */
export function planGrant({ role, days, plan, suiteTier }) {
  const d = parseInt(days, 10);
  if (!d || d < 1 || d > 730) return { error: 'Enter between 1 and 730 days.' };
  const isOwner = !role || role === 'pet_owner' || role === 'user';
  const tier = suiteTier ? String(suiteTier).toLowerCase() : null;

  if (isOwner) {
    const p = plan || 'user_premium';
    if (!OWNER_PLANS.includes(p)) return { error: 'This is a pet owner account — choose User Premium.' };
    if (tier) return { error: 'Business Suite plans are only for professional accounts.' };
    return { kind: 'owner', days: d, plan: p, suiteTier: null };
  }

  const p = plan || null;
  if (p && !PRO_PLANS.includes(p)) return { error: 'This is a professional account — choose Basic, Starter or Pro (not User Premium).' };
  if (tier && !SUITE_TIERS.includes(tier)) return { error: `Business Suite plan must be one of: ${SUITE_TIERS.join(', ')}.` };
  if (!p && !tier) return { error: 'Choose a professional plan, a Business Suite plan, or both.' };
  return { kind: 'professional', days: d, plan: p, suiteTier: tier };
}

/** Apply a validated grant. Models are passed in so this can be tested. */
export async function applyGrant({ user, grant, Subscription, User, now = new Date(), adminRef = 'admin' }) {
  const ref = `admin-grant-${adminRef}-${now.getTime()}`;
  const parts = [];

  if (grant.kind === 'owner') {
    const active = user.subscription?.status === 'active' ? user.subscription.endDate : null;
    const end = extend(active, grant.days, now);
    await User.updateOne({ _id: user._id }, { $set: {
      'subscription.plan': grant.plan, 'subscription.status': 'active', 'subscription.startDate': now,
      'subscription.endDate': end, 'subscription.isActive': true,
    } });
    parts.push(`${grant.plan.replace('user_', 'User ')} until ${end.toISOString().slice(0, 10)}`);
    return { message: `Granted ${grant.days} days: ${parts.join('; ')}.`, ref };
  }

  if (grant.plan) {
    // Extend the latest active subscription of the same plan, else start a new one.
    const current = await Subscription.findOne({ user: user._id, status: 'active', endDate: { $gte: now } }).sort({ endDate: -1 });
    if (current && current.plan === grant.plan) {
      current.endDate = extend(current.endDate, grant.days, now);
      current.paymentReference = ref;
      await current.save();
      parts.push(`${grant.plan} plan extended to ${current.endDate.toISOString().slice(0, 10)}`);
    } else {
      const end = new Date(now.getTime() + grant.days * DAY_MS);
      await Subscription.create({
        user: user._id, plan: grant.plan, amount: 0, status: 'active', startDate: now, endDate: end, paymentReference: ref,
      });
      parts.push(`${grant.plan} plan until ${end.toISOString().slice(0, 10)}`);
    }
  }

  if (grant.suiteTier) {
    const samePaidTier = user.plan?.tier === grant.suiteTier ? user.plan.activeUntil : null;
    const tierEnd = extend(samePaidTier, grant.days, now);
    const addonEnd = extend(user.businessAddon?.activeUntil, grant.days, now);
    await User.updateOne({ _id: user._id }, { $set: {
      'plan.tier': grant.suiteTier, 'plan.activeUntil': tierEnd, 'plan.lastPaymentReference': ref,
      'businessAddon.activeUntil': addonEnd, 'businessAddon.lastPaymentReference': ref,
    } });
    parts.push(`Business Suite ${grant.suiteTier} until ${tierEnd.toISOString().slice(0, 10)}`);
  }

  return { message: `Granted ${grant.days} days: ${parts.join('; ')}.`, ref };
}
