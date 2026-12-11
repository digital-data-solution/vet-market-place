import express from 'express';
import {
  getPracticePricing,
  getPracticeStatus,
  createPracticePayment,
  listClients,
  createClient,
  updateClient,
  deleteClient,
  listPatients,
  createPatient,
  getPatient,
  updatePatient,
  deletePatient,
  createTreatment,
  updateTreatment,
  deleteTreatment,
  createVaccination,
  updateVaccination,
  deleteVaccination,
  createLabResult,
  updateLabResult,
  deleteLabResult,
  getDueSoon,
} from '../api/practice.controller.js';
import {
  listHospitalizations,
  admitPatient,
  addHospitalizationLog,
  updateHospitalization,
  dischargePatient, addOrder, stopOrder, recordDose, wardDue,
  deleteHospitalization,
  createSurgery,
  updateSurgery,
  deleteSurgery,
  createGrooming,
  updateGrooming,
  deleteGrooming,
  createProcedure,
  updateProcedure,
  deleteProcedure,
  getPatientClinical,
} from '../api/practice.clinical.controller.js';
import {
  listFees, createFee, updateFee, deleteFee, listPatientInvoices, listOutstanding, getClientStatement } from '../api/practice.billing.controller.js';
import {
  listAppointments, createAppointment, updateAppointment, deleteAppointment, listReminders, markReminder,
} from '../api/practice.schedule.controller.js';
import businessAuth from '../middlewares/businessAuth.js';
import { sharePatient, unsharePatient } from '../api/petRecord.controller.js';
import { getFlowBoard, checkIn, setFlowStage, requestLabs, labQueue, labAlerts, markLabsSeen, saveTriage, getTriage } from '../api/practice.flow.controller.js';
import { addProblem, updateProblem, deleteProblem, issueCertificate } from '../api/practice.records.controller.js';
import { listBookingRequests, handleBookingRequest } from '../api/practice.booking.controller.js';
import { listDocuments, createEstimate, updateEstimate, setEstimateStatus, createConsent } from '../api/practice.docs.controller.js';

import { listOwnerUpdates, handleOwnerUpdate } from '../api/practice.ownerUpdates.controller.js';

const router = express.Router();

router.get('/pricing', getPracticePricing); // public — safe to show unauthenticated

// Dual-mode: the vet owner's Supabase token OR a scoped staff token (reception,
// vet, lab tech). The controller (requireVet) resolves the tenant + permissions.
router.use(businessAuth);

router.get('/status', getPracticeStatus);
router.post('/pay',    createPracticePayment);
router.get('/due-soon', getDueSoon);

router.get('/clients',      listClients);
router.post('/clients',     createClient);
router.put('/clients/:id',    updateClient);
router.delete('/clients/:id', deleteClient);

router.get('/patients',       listPatients);
router.post('/patients',      createPatient);
router.get('/patients/:id',   getPatient);
router.put('/patients/:id',    updatePatient);
router.delete('/patients/:id', deletePatient);
router.post('/patients/:id/share',   sharePatient);
router.delete('/patients/:id/share', unsharePatient);

router.post('/patients/:patientId/treatments', createTreatment);
router.put('/treatments/:id',    updateTreatment);
router.delete('/treatments/:id', deleteTreatment);

router.post('/patients/:patientId/vaccinations', createVaccination);
router.put('/vaccinations/:id',    updateVaccination);
router.delete('/vaccinations/:id', deleteVaccination);

router.post('/patients/:patientId/lab', createLabResult);
router.post('/patients/:patientId/lab-requests', requestLabs); // doctor orders tests
router.post('/patients/:patientId/lab-seen', markLabsSeen);    // doctor opened results
router.get('/lab-queue', labQueue);                            // lab: tests waiting
router.get('/lab-alerts', labAlerts);                          // doctor: results ready

// Estimates + consent forms
router.get('/patients/:id/documents', listDocuments);
router.post('/patients/:id/estimates', createEstimate);
router.put('/estimates/:id', updateEstimate);
router.post('/estimates/:id/status', setEstimateStatus);
router.get('/booking-requests', listBookingRequests);
router.post('/booking-requests/:id', handleBookingRequest);
router.get('/owner-updates', listOwnerUpdates);
router.post('/owner-updates/:id', handleOwnerUpdate);
router.post('/patients/:id/consents', createConsent);

// Problem list + certificates
router.post('/patients/:id/problems', addProblem);
router.put('/patients/:id/problems/:problemId', updateProblem);
router.delete('/patients/:id/problems/:problemId', deleteProblem);
router.post('/patients/:id/certificates', issueCertificate);

// Patient flow board
router.get('/flow', getFlowBoard);
router.post('/flow/check-in', checkIn);
router.post('/flow/:id/stage', setFlowStage);
router.post('/flow/:id/triage', saveTriage); // weight + vitals before the doctor
router.get('/patients/:patientId/triage', getTriage);
router.put('/lab/:id',    updateLabResult);
router.delete('/lab/:id', deleteLabResult);

// ── Clinical extensions: hospitalization (wards), surgery, grooming ──────────
router.get('/patients/:patientId/clinical', getPatientClinical);

// Billing — fee list, invoices per patient, unpaid bills
router.get('/fees',        listFees);
router.post('/fees',       createFee);
router.put('/fees/:id',    updateFee);
router.delete('/fees/:id', deleteFee);
router.get('/patients/:patientId/invoices', listPatientInvoices);
router.get('/outstanding', listOutstanding);
router.get('/clients/:clientId/statement', getClientStatement);

// Diary + reminders
router.get('/appointments',        listAppointments);
router.post('/appointments',       createAppointment);
router.put('/appointments/:id',    updateAppointment);
router.delete('/appointments/:id', deleteAppointment);
router.get('/reminders',       listReminders);
router.post('/reminders/mark', markReminder);

router.get('/hospitalizations', listHospitalizations); // ward board (?status=&patientId=)
router.post('/patients/:patientId/hospitalizations', admitPatient);
router.post('/hospitalizations/:id/logs', addHospitalizationLog);
router.post('/hospitalizations/:id/discharge', dischargePatient);
router.post('/hospitalizations/:id/orders', addOrder);            // doctor: treatment sheet order
router.post('/hospitalizations/:id/orders/:orderId/stop', stopOrder);
router.post('/hospitalizations/:id/doses', recordDose);             // doctor or nursing: given / skipped
router.get('/ward/due', wardDue);
router.put('/hospitalizations/:id', updateHospitalization);
router.delete('/hospitalizations/:id', deleteHospitalization);

router.post('/patients/:patientId/surgeries', createSurgery);
router.put('/surgeries/:id', updateSurgery);
router.delete('/surgeries/:id', deleteSurgery);

router.post('/patients/:patientId/grooming', createGrooming);
router.put('/grooming/:id', updateGrooming);
router.delete('/grooming/:id', deleteGrooming);

router.post('/patients/:patientId/procedures', createProcedure);
router.put('/procedures/:id', updateProcedure);
router.delete('/procedures/:id', deleteProcedure);

export default router;
