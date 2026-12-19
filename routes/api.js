const express = require('express');
const repo = require('../db/repository');
const { checkConnection } = require('../db/pool');
const { asyncHandler, todayISO } = require('../lib/formatters');

const router = express.Router();

function parseId(raw) {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

router.get(
  '/health',
  asyncHandler(async (req, res) => {
    await checkConnection();
    res.json({ status: 'ok', service: 'smilecare-api', database: 'postgresql' });
  })
);

router.get(
  '/dashboard',
  asyncHandler(async (req, res) => {
    const [stats, todayAppointments, recentPayments] = await Promise.all([
      repo.getDashboardStats(),
      repo.getTodayAppointments(),
      repo.getRecentPayments(10)
    ]);
    res.json({ stats, todayAppointments, recentPayments });
  })
);

// Patients REST API
router.get(
  '/patients',
  asyncHandler(async (req, res) => {
    const patients = await repo.listPatients(req.query.q || '');
    res.json({ data: patients });
  })
);

router.get(
  '/patients/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid patient ID' });

    const patient = await repo.getPatientById(id);
    if (!patient) return res.status(404).json({ error: 'Patient not found' });

    const [treatments, appointments, invoices] = await Promise.all([
      repo.listPatientTreatments(id),
      repo.listPatientAppointments(id),
      repo.listPatientInvoices(id)
    ]);
    res.json({ data: { ...patient, treatments, appointments, invoices } });
  })
);

router.post(
  '/patients',
  asyncHandler(async (req, res) => {
    const { patient_code, name } = req.body || {};
    if (!patient_code || !name || !String(patient_code).trim() || !String(name).trim()) {
      return res.status(400).json({ error: 'patient_code and name are required' });
    }
    try {
      const created = await repo.createPatient(req.body);
      res.status(201).json({ data: created });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ error: 'patient_code already exists' });
      }
      throw err;
    }
  })
);

router.put(
  '/patients/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid patient ID' });
    if (!req.body?.name || !String(req.body.name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const updated = await repo.updatePatient(id, req.body);
    if (!updated) return res.status(404).json({ error: 'Patient not found' });
    res.json({ data: updated });
  })
);

router.delete(
  '/patients/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid patient ID' });
    const removed = await repo.deletePatient(id);
    if (!removed) return res.status(404).json({ error: 'Patient not found' });
    res.json({ deleted: true });
  })
);

// Treatment Catalog REST API
router.get(
  '/catalog',
  asyncHandler(async (req, res) => {
    const activeOnly = req.query.active === 'true';
    const items = await repo.listCatalog(activeOnly);
    res.json({ data: items });
  })
);

router.post(
  '/catalog',
  asyncHandler(async (req, res) => {
    const { code, name, default_fee } = req.body || {};
    if (!code || !name || Number(default_fee) < 0) {
      return res.status(400).json({ error: 'code, name, and non-negative default_fee are required' });
    }
    try {
      const item = await repo.createCatalogItem(req.body);
      res.status(201).json({ data: item });
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'Service code or name already exists' });
      throw err;
    }
  })
);

router.put(
  '/catalog/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid catalog ID' });
    try {
      const item = await repo.updateCatalogItem(id, req.body || {});
      if (!item) return res.status(404).json({ error: 'Service not found' });
      res.json({ data: item });
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'Service code or name already exists' });
      throw err;
    }
  })
);

router.delete(
  '/catalog/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid catalog ID' });
    const removed = await repo.deleteCatalogItem(id);
    if (!removed) return res.status(404).json({ error: 'Service not found' });
    res.json({ deleted: true });
  })
);

// Appointments REST API
router.get(
  '/appointments',
  asyncHandler(async (req, res) => {
    const items = await repo.listAppointments({
      date: req.query.date || '',
      status: req.query.status || '',
      q: req.query.q || ''
    });
    res.json({ data: items });
  })
);

router.post(
  '/appointments',
  asyncHandler(async (req, res) => {
    const { patient_id, appointment_date, appointment_time, reason } = req.body || {};
    if (!parseId(patient_id) || !appointment_date || !appointment_time || !reason) {
      return res.status(400).json({ error: 'patient_id, appointment_date, appointment_time, and reason are required' });
    }
    const created = await repo.createAppointment(req.body);
    res.status(201).json({ data: created });
  })
);

router.patch(
  '/appointments/:id/status',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const { status } = req.body || {};
    if (!id || !status) return res.status(400).json({ error: 'Valid id and status are required' });
    const updated = await repo.updateAppointmentStatus(id, status);
    if (!updated) return res.status(404).json({ error: 'Appointment not found' });
    res.json({ data: updated });
  })
);

router.delete(
  '/appointments/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid appointment ID' });
    const removed = await repo.deleteAppointment(id);
    if (!removed) return res.status(404).json({ error: 'Appointment not found' });
    res.json({ deleted: true });
  })
);

// Treatments REST API
router.post(
  '/patients/:patientId/treatments',
  asyncHandler(async (req, res) => {
    const patientId = parseId(req.params.patientId);
    if (!patientId) return res.status(400).json({ error: 'Invalid patient ID' });
    const patient = await repo.getPatientById(patientId);
    if (!patient) return res.status(404).json({ error: 'Patient not found' });

    const { treatment_name, agreed_fee, discount = 0 } = req.body || {};
    if (!treatment_name || Number(agreed_fee) < 0 || Number(discount) < 0 || Number(discount) > Number(agreed_fee)) {
      return res.status(400).json({ error: 'Valid treatment_name, agreed_fee, and discount are required' });
    }
    const result = await repo.createTreatment(patientId, {
      ...req.body,
      start_date: req.body.start_date || todayISO()
    });
    res.status(201).json({ data: result });
  })
);

router.put(
  '/treatments/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid treatment ID' });
    const updated = await repo.updateTreatment(id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Treatment not found' });
    res.json({ data: updated });
  })
);

router.delete(
  '/treatments/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid treatment ID' });
    const removed = await repo.deleteTreatment(id);
    if (!removed) return res.status(404).json({ error: 'Treatment not found' });
    res.json({ deleted: true });
  })
);

// Invoices & Payments REST API
router.get(
  '/invoices',
  asyncHandler(async (req, res) => {
    const invoices = await repo.listInvoices({
      status: req.query.status || '',
      q: req.query.q || ''
    });
    res.json({ data: invoices });
  })
);

router.get(
  '/invoices/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid invoice ID' });
    const invoice = await repo.getInvoiceById(id);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    res.json({ data: invoice });
  })
);

router.get(
  '/payments',
  asyncHandler(async (req, res) => {
    const payments = await repo.listPayments({
      q: req.query.q || '',
      method: req.query.method || ''
    });
    res.json({ data: payments });
  })
);

router.post(
  '/treatments/:treatmentId/payments',
  asyncHandler(async (req, res) => {
    const treatmentId = parseId(req.params.treatmentId);
    if (!treatmentId) return res.status(400).json({ error: 'Invalid treatment ID' });
    const amount = Number(req.body?.amount || 0);
    if (Number.isNaN(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Payment amount must be greater than zero' });
    }
    const payment = await repo.recordPayment(treatmentId, req.body);
    if (!payment) return res.status(404).json({ error: 'Treatment not found' });
    res.status(201).json({ data: payment });
  })
);

router.delete(
  '/payments/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid payment ID' });
    const removed = await repo.deletePayment(id);
    if (!removed) return res.status(404).json({ error: 'Payment not found' });
    res.json({ deleted: true });
  })
);

module.exports = router;
