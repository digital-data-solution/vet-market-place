import { jest } from '@jest/globals';
import StaffMember from '../src/models/StaffMember.js';
import BusinessProfile from '../src/models/BusinessProfile.js';
import User from '../src/models/User.js';
import { staffLogin } from '../src/api/business.controller.js';

const resMock = () => { const r = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const staffDoc = (over) => ({
  _id: 'staff1', owner: 'owner1', name: 'Dr Test', role: 'owner', permissions: {}, trialAsOwner: true,
  trialExpiresAt: new Date(Date.now() + 86400000), trialFirstOpenedAt: null,
  comparePassword: jest.fn(async (p) => p === 'right-pass'), save: jest.fn(), ...over,
});
const mockFind = (doc) => jest.spyOn(StaffMember, 'findOne').mockReturnValue({ select: () => Promise.resolve(doc) });

beforeAll(() => { process.env.STAFF_TOKEN_SECRET = process.env.STAFF_TOKEN_SECRET || 'test-secret'; });
afterEach(() => jest.restoreAllMocks());

describe('staffLogin for a trial owner', () => {
  test('right password opens the trial space and counts an open', async () => {
    mockFind(staffDoc());
    jest.spyOn(BusinessProfile, 'findOne').mockReturnValue({ select: () => Promise.resolve({ headerName: 'Test Clinic' }) });
    const upd = jest.spyOn(StaffMember, 'updateOne').mockResolvedValue({});
    const addon = jest.spyOn(User, 'findById');
    const res = resMock();
    await staffLogin({ body: { username: 'dr.test', password: 'right-pass' } }, res);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data.staff.trial).toBe(true);
    expect(body.data.staff.businessName).toBe('Test Clinic');
    expect(typeof body.data.token).toBe('string');
    expect(upd.mock.calls[0][1].$inc).toEqual({ trialOpens: 1 });
    expect(addon).not.toHaveBeenCalled();
  });
  test('wrong password is refused', async () => {
    mockFind(staffDoc());
    const res = resMock();
    await staffLogin({ body: { username: 'dr.test', password: 'nope' } }, res);
    expect(res.status).toHaveBeenCalledWith(401);
  });
  test('ended trial is refused', async () => {
    mockFind(staffDoc({ trialExpiresAt: new Date(Date.now() - 1000) }));
    const res = resMock();
    await staffLogin({ body: { username: 'dr.test', password: 'right-pass' } }, res);
    expect(res.status).toHaveBeenCalledWith(410);
  });
});
