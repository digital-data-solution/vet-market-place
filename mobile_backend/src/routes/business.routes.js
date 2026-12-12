import rateLimit from 'express-rate-limit';
import express from 'express';
import {
  getBusinessPricing,
  getBusinessStatus,
  createBusinessPayment,
  createSeatPayment,
  listProducts,
  createProduct,
  getProduct,
  updateProduct,
  deleteProduct,
  restockProduct,
  adjustProduct,
  listProductMovements,
  listExpiring,
  writeOffBatch,
  listMovements,
  createSale,
  listSales,
  getSale,
  addSalePayment, createCreditNote, getCreditNote, startTrial, startSelfTrial, startDemo, getReorderList, listPurchaseOrders, createPurchaseOrder, receivePurchaseOrder, cancelPurchaseOrder, businessSignup,
  getControlledRegister,
  getSalesSummary,
  listCustomers,
  listStaff,
  createStaff,
  updateStaff,
  deleteStaff,
  verifyStaffPin,
  staffLogin,
  staffMe,
  recordClinicUse, listClinicUse, getStoreReport,
} from '../api/business.controller.js';
import businessAuth from '../middlewares/businessAuth.js';
import noDemo from '../middlewares/demoGuard.js';

const router = express.Router();

// Public — safe unauthenticated
router.get('/pricing', getBusinessPricing);
router.post('/staff/login', staffLogin);
router.post('/trial/start', startTrial); // public no-password trial link
router.post('/demo/start', startDemo);   // public shared demo clinic (sample data)
router.post('/signup', rateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: { success: false, message: 'Too many sign-ups from here. Please try again later.' } }), businessSignup);

// Everything below requires owner (Supabase) OR staff (scoped) auth
router.use(businessAuth);

router.get('/status', getBusinessStatus);
router.post('/trial/self', noDemo, startSelfTrial); // one-time 30-day trial for existing accounts
router.post('/pay',        createBusinessPayment);
router.post('/seats/pay',  createSeatPayment);

// Inventory
router.get('/products',               listProducts);
router.post('/products',              createProduct);
router.get('/products/:id',           getProduct);
router.put('/products/:id',           updateProduct);
router.delete('/products/:id',        deleteProduct);
router.post('/products/:id/restock',  restockProduct);
router.post('/products/:id/adjust',   adjustProduct);
router.get('/products/:id/movements', listProductMovements);

// Batches / expiry (FEFO)
router.get('/batches/expiring',            listExpiring);
router.post('/batches/:batchId/write-off', writeOffBatch);

// Audit log
router.get('/movements', listMovements);
router.get('/controlled-register', getControlledRegister);

// Reorder list + supplier orders
router.get('/reorder', getReorderList);
router.get('/purchase-orders', listPurchaseOrders);
router.post('/purchase-orders', createPurchaseOrder);
router.post('/purchase-orders/:id/receive', receivePurchaseOrder);
router.post('/purchase-orders/:id/cancel', cancelPurchaseOrder);

// Clinic use (consumables / drugs used in treatment) + store report
router.post('/clinic-use', recordClinicUse);
router.get('/clinic-use',  listClinicUse);
router.get('/store-report', getStoreReport);

// Point of sale
router.post('/sales',        createSale);
router.get('/sales',         listSales);
router.get('/sales/summary', getSalesSummary);
router.get('/sales/:id',     getSale);
router.post('/sales/:id/payments', addSalePayment);
router.post('/sales/:id/credit-note', createCreditNote);
router.get('/credit-notes/:id', getCreditNote);

// Customers
router.get('/customers', listCustomers);

// Staff / sales reps
router.get('/staff',             listStaff);
router.post('/staff',            noDemo, createStaff);
router.get('/staff/me',          staffMe);
router.post('/staff/verify-pin', verifyStaffPin);
router.put('/staff/:id',         noDemo, updateStaff);
router.delete('/staff/:id',      noDemo, deleteStaff);

export default router;
