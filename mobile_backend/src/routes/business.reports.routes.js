import express from 'express';
import {
  getBusinessProfile,
  updateBusinessProfile,
  getReceipt,
  getDay,
  getDayCsv,
  closeDay,
  listDayCloses,
  getMonth,
  getMonthCsv,
  getSettings,
  setOwnerPin,
  verifyOwnerPin,
  getZatcaStatus,
  connectZatca,
  retryZatca,
} from '../api/business.reports.controller.js';
import businessAuth from '../middlewares/businessAuth.js';
import noDemo from '../middlewares/demoGuard.js';

const router = express.Router();

router.use(businessAuth);

// Self-service Settings hub (entitlements + profile + completion + PIN state)
router.get('/settings', getSettings);
router.post('/owner-pin', noDemo, setOwnerPin);
router.post('/verify-owner-pin', verifyOwnerPin);

// Receipt identity (logo/header/footer)
router.get('/business-profile', getBusinessProfile);
router.put('/business-profile', noDemo, updateBusinessProfile);

// Saudi ZATCA phase 2 (Fatoora): connect with OTP, status, retry reporting
router.get('/zatca', getZatcaStatus);
router.post('/zatca/connect', noDemo, connectZatca);
router.post('/zatca/retry', noDemo, retryZatca);

// Receipt data for one sale
router.get('/receipt/:saleId', getReceipt);

// Daily transactions (view + CSV) — each calendar day, timezone-aware
router.get('/day',      getDay);
router.get('/day.csv',  getDayCsv);

// End-of-day close (Z report) with cash reconciliation
router.post('/close-day',  closeDay);
router.get('/day-closes',  listDayCloses);

// Monthly balancing
router.get('/month',     getMonth);
router.get('/month.csv', getMonthCsv);

export default router;
