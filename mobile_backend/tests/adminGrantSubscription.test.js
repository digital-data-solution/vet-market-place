import { planGrant, applyGrant } from '../src/api/admin.grantSubscription.js';

const NOW = new Date('2026-12-04T12:00:00Z');
const day = (n) => new Date(NOW.getTime() + n * 86400000);

function fakeModels({ activeSub = null } = {}) {
  const userUpdates = []; const created = [];
  const User = { updateOne: async (_q, u) => { userUpdates.push(u.$set); } };
  const Subscription = {
    findOne: () => ({ sort: async () => activeSub }),
    create: async (doc) => { created.push(doc); return doc; },
  };
  return { User, Subscription, userUpdates, created };
}

describe('planGrant', () => {
  test('vet with no choices is refused instead of silently doing nothing', () => {
    expect(planGrant({ role: 'vet', days: 30 }).error).toMatch(/Choose/);
  });
  test('vet cannot be given the pet-owner plan', () => {
    expect(planGrant({ role: 'vet', days: 30, plan: 'user_premium' }).error).toMatch(/professional account/);
  });
  test('pet owner cannot be given a Suite tier', () => {
    expect(planGrant({ role: 'pet_owner', days: 30, suiteTier: 'clinic' }).error).toMatch(/only for professional/);
  });
  test('valid vet grant', () => {
    expect(planGrant({ role: 'vet', days: '365', plan: 'starter', suiteTier: 'Clinic' }))
      .toEqual({ kind: 'professional', days: 365, plan: 'starter', suiteTier: 'clinic' });
  });
  test('days are bounded', () => {
    expect(planGrant({ role: 'vet', days: 0, plan: 'pro' }).error).toBeTruthy();
    expect(planGrant({ role: 'vet', days: 9999, plan: 'pro' }).error).toBeTruthy();
  });
});

describe('applyGrant', () => {
  const vet = { _id: 'u1', role: 'vet', plan: { tier: 'hospital', activeUntil: day(-100) }, businessAddon: { activeUntil: day(10) } };

  test('vet: creates a professional subscription doc and sets the Suite tier', async () => {
    const m = fakeModels();
    const grant = planGrant({ role: 'vet', days: 30, plan: 'starter', suiteTier: 'clinic' });
    const r = await applyGrant({ user: vet, grant, ...m, now: NOW });
    expect(m.created).toHaveLength(1);
    expect(m.created[0]).toMatchObject({ user: 'u1', plan: 'starter', status: 'active', amount: 0, endDate: day(30) });
    expect(m.userUpdates[0]).toMatchObject({ 'plan.tier': 'clinic', 'plan.activeUntil': day(30), 'businessAddon.activeUntil': day(40) });
    expect(m.userUpdates[0]).not.toHaveProperty('subscription.plan');
    expect(r.message).toMatch(/starter plan until 2027-01-03; Business Suite clinic until 2027-01-03/);
  });

  test('vet: extends an active subscription of the same plan', async () => {
    let saved = false;
    const sub = { plan: 'starter', endDate: day(5), save: async () => { saved = true; } };
    const m = fakeModels({ activeSub: sub });
    await applyGrant({ user: vet, grant: planGrant({ role: 'vet', days: 30, plan: 'starter' }), ...m, now: NOW });
    expect(sub.endDate).toEqual(day(35));
    expect(saved).toBe(true);
    expect(m.created).toHaveLength(0);
    expect(m.userUpdates).toHaveLength(0);
  });

  test('pet owner: writes the owner subscription as before', async () => {
    const m = fakeModels();
    await applyGrant({ user: { _id: 'u2', role: 'pet_owner' }, grant: planGrant({ role: 'pet_owner', days: 30 }), ...m, now: NOW });
    expect(m.userUpdates[0]).toMatchObject({ 'subscription.plan': 'user_premium', 'subscription.status': 'active', 'subscription.endDate': day(30) });
    expect(m.created).toHaveLength(0);
  });
});
