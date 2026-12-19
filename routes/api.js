const express = require('express');
const repo = require('../db/repository');
const { checkConnection } = require('../db/pool');
const { asyncHandler, todayISO } = require('../lib/formatters');
const { normalizePakistaniPhone } = require('../lib/phone');
const { safeTokenEqual } = require('../lib/security');
const {
  sendAppointmentConfirmationWhatsApp,
  sendTurnAlertWhatsApp,
  sendInvoiceBillWhatsApp,
  sendPaymentReceiptWhatsApp,
  retryWhatsAppLog
} = require('../lib/whatsapp');
const { runDailyReminders } = require('../lib/scheduler');
const { requireAuth, requireRoles, getClientIp } = require('../lib/middleware');

const router = express.Router();

function parseId(raw) {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

// Public Health Endpoint
router.get(
  '/health',
  asyncHandler(async (req, res) => {
    await checkConnection();
    res.json({ status: 'ok', service: 'smilecare-api', database: 'postgresql' });
  })
);

// Render Cron / External Scheduler endpoint (authorized by CRON_SECRET or Admin session)
router.post(
  '/cron/reminders',
  asyncHandler(async (req, res) => {
    const cronSecret = (process.env.CRON_SECRET || '').trim();
    const bearer = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    const headerSecret = (req.get('x-cron-secret') || bearer || '').trim();

    const authorizedBySecret = Boolean(cronSecret && safeTokenEqual(headerSecret, cronSecret));
    const authorizedByAdmin = Boolean(req.user && req.user.role === 'Admin');

    if (!authorizedBySecret && !authorizedByAdmin) {
      return res.status(401).json({ error: 'Unauthorized cron trigger.' });
    }

    const summary = await runDailyReminders();
    return res.json({ ok: true, summary });
  })
);

// All other API endpoints require authentication
router.use(requireAuth);

router.get(
  '/dashboard',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const isDoctor = req.user.role === 'Doctor';
    const [stats, todayAppointments, recentPayments] = await Promise.all([
      repo.getDashboardStats(isDoctor ? req.user : null),
      repo.getTodayAppointments(isDoctor ? req.user : null),
      isDoctor ? Promise.resolve([]) : repo.getRecentPayments(10)
    ]);
    res.json({ stats, todayAppointments, recentPayments });
  })
);

// Patients REST API
router.get(
  '/patients',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const patients = await repo.listPatients(req.query.q || '');
    res.json({ data: patients });
  })
);

router.get(
  '/patients/:id',
  requireRoles('Admin', 'Doctor', 'Receptionist', 'Patient'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid patient ID' });

    if (req.user.role === 'Patient' && req.user.patient_id !== id) {
      return res.status(403).json({ error: 'You can only view your own patient record.' });
    }

    const patient = await repo.getPatientById(id);
    if (!patient) return res.status(404).json({ error: 'Patient not found' });

    const isDoctor = req.user.role === 'Doctor';
    const [treatments, appointments, invoices] = await Promise.all([
      repo.listPatientTreatments(id),
      repo.listPatientAppointments(id),
      isDoctor ? Promise.resolve([]) : repo.listPatientInvoices(id)
    ]);
    res.json({ data: { ...patient, treatments, appointments, invoices } });
  })
);

router.post(
  '/patients',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const { patient_code, name } = req.body || {};
    if (!patient_code || !name || !String(patient_code).trim() || !String(name).trim()) {
      return res.status(400).json({ error: 'patient_code and name are required' });
    }

    let phone = null;
    try {
      phone = normalizePakistaniPhone(req.body.phone);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    try {
      const created = await repo.createPatient({ ...req.body, phone });
      await repo.logAudit({
        user: req.user,
        action: 'CREATE',
        entityType: 'patient',
        entityId: created.id,
        summary: `API registered patient ${created.name} (${created.patient_code})`,
        newValues: created,
        ipAddress: getClientIp(req)
      });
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
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid patient ID' });
    if (!req.body?.name || !String(req.body.name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }

    const existing = await repo.getPatientById(id);
    if (!existing) return res.status(404).json({ error: 'Patient not found' });

    let phone = null;
    try {
      phone = normalizePakistaniPhone(req.body.phone);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const updated = await repo.updatePatient(id, { ...req.body, phone });
    await repo.logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'patient',
      entityId: id,
      summary: `API updated patient ${updated.name} (${updated.patient_code})`,
      oldValues: existing,
      newValues: updated,
      ipAddress: getClientIp(req)
    });
    res.json({ data: updated });
  })
);

router.delete(
  '/patients/:id',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid patient ID' });
    const removed = await repo.deletePatient(id);
    if (!removed) return res.status(404).json({ error: 'Patient not found' });

    await repo.logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'patient',
      entityId: id,
      summary: `API deleted patient ${removed.name} (${removed.patient_code})`,
      oldValues: removed,
      ipAddress: getClientIp(req)
    });
    res.json({ deleted: true });
  })
);

// Treatment Catalog REST API
router.get(
  '/catalog',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const activeOnly = req.query.active === 'true';
    const items = await repo.listCatalog(activeOnly);
    res.json({ data: items });
  })
);

router.post(
  '/catalog',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const { code, name, default_fee } = req.body || {};
    if (!code || !name || Number(default_fee) < 0) {
      return res.status(400).json({ error: 'code, name, and non-negative default_fee are required' });
    }
    try {
      const item = await repo.createCatalogItem(req.body);
      await repo.logAudit({
        user: req.user,
        action: 'CREATE',
        entityType: 'catalog',
        entityId: item.id,
        summary: `API added catalog service ${item.name}`,
        newValues: item,
        ipAddress: getClientIp(req)
      });
      res.status(201).json({ data: item });
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'Service code or name already exists' });
      throw err;
    }
  })
);

router.put(
  '/catalog/:id',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid catalog ID' });
    const existing = await repo.getCatalogItemById(id);
    if (!existing) return res.status(404).json({ error: 'Service not found' });

    try {
      const item = await repo.updateCatalogItem(id, req.body || {});
      await repo.logAudit({
        user: req.user,
        action: 'UPDATE',
        entityType: 'catalog',
        entityId: id,
        summary: `API updated catalog service ${item.name}`,
        oldValues: existing,
        newValues: item,
        ipAddress: getClientIp(req)
      });
      res.json({ data: item });
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'Service code or name already exists' });
      throw err;
    }
  })
);

router.delete(
  '/catalog/:id',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid catalog ID' });
    const removed = await repo.deleteCatalogItem(id);
    if (!removed) return res.status(404).json({ error: 'Service not found' });

    await repo.logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'catalog',
      entityId: id,
      summary: `API deleted catalog service ${removed.name}`,
      oldValues: removed,
      ipAddress: getClientIp(req)
    });
    res.json({ deleted: true });
  })
);

// Appointments REST API
router.get(
  '/appointments',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const items = await repo.listAppointments({
      date: req.query.date || '',
      status: req.query.status || '',
      q: req.query.q || '',
      doctorUser: req.user.role === 'Doctor' ? req.user : null
    });
    res.json({ data: items });
  })
);

router.post(
  '/appointments',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const { patient_id, appointment_date, appointment_time, reason } = req.body || {};
    if (!parseId(patient_id) || !appointment_date || !appointment_time || !reason) {
      return res.status(400).json({ error: 'patient_id, appointment_date, appointment_time, and reason are required' });
    }
    const [patient, created] = await Promise.all([
      repo.getPatientById(parseId(patient_id)),
      repo.createAppointment(req.body)
    ]);
    if (patient && patient.phone) {
      await sendAppointmentConfirmationWhatsApp({
        appointment: created,
        patient,
        sentBy: req.user.id
      });
    }
    await repo.logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'appointment',
      entityId: created.id,
      summary: `API booked appointment #${created.id} (Token #${created.token_number})`,
      newValues: created,
      ipAddress: getClientIp(req)
    });
    res.status(201).json({ data: created });
  })
);

router.patch(
  '/appointments/:id/status',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const { status } = req.body || {};
    if (!id || !status) return res.status(400).json({ error: 'Valid id and status are required' });

    const existing = await repo.getAppointmentById(id);
    if (!existing) return res.status(404).json({ error: 'Appointment not found' });
    if (
      req.user.role === 'Doctor' &&
      existing.doctor_id !== req.user.id &&
      String(existing.doctor_name || '').toLowerCase() !== String(req.user.full_name || '').toLowerCase()
    ) {
      return res.status(403).json({ error: 'You can only update your own appointments.' });
    }

    const result = await repo.updateAppointmentStatus(id, status);
    const updated = result.updated;
    if (result.turnAlertTarget) {
      const target = result.turnAlertTarget;
      await sendTurnAlertWhatsApp({
        appointment: target,
        patient: { id: target.patient_id, name: target.patient_name, phone: target.patient_phone },
        sentBy: req.user.id
      });
    }
    await repo.logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'appointment',
      entityId: id,
      summary: `API updated appointment #${id} status to ${status}`,
      oldValues: { status: existing.status },
      newValues: { status: updated.status },
      ipAddress: getClientIp(req)
    });
    res.json({ data: updated });
  })
);

router.delete(
  '/appointments/:id',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid appointment ID' });
    const removed = await repo.deleteAppointment(id);
    if (!removed) return res.status(404).json({ error: 'Appointment not found' });

    await repo.logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'appointment',
      entityId: id,
      summary: `API deleted appointment #${id}`,
      oldValues: removed,
      ipAddress: getClientIp(req)
    });
    res.json({ deleted: true });
  })
);

// Treatments REST API
router.post(
  '/patients/:patientId/treatments',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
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
      doctor_id: req.user.role === 'Doctor' ? req.user.id : req.body.doctor_id,
      start_date: req.body.start_date || todayISO()
    });
    if (patient.phone) {
      await sendInvoiceBillWhatsApp({
        invoice: { ...result.invoice, paid_amount: 0, balance_due: result.invoice.total_amount },
        patient,
        sentBy: req.user.id
      });
    }
    await repo.logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'treatment',
      entityId: result.treatment.id,
      summary: `API created treatment "${result.treatment.treatment_name}" for ${patient.name}`,
      newValues: result.treatment,
      ipAddress: getClientIp(req)
    });
    res.status(201).json({ data: result });
  })
);

router.put(
  '/treatments/:id',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid treatment ID' });
    const existing = await repo.getTreatmentById(id);
    if (!existing) return res.status(404).json({ error: 'Treatment not found' });

    const updated = await repo.updateTreatment(id, req.body || {});
    await repo.logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'treatment',
      entityId: id,
      summary: `API updated treatment #${id}`,
      oldValues: existing,
      newValues: updated,
      ipAddress: getClientIp(req)
    });
    res.json({ data: updated });
  })
);

router.delete(
  '/treatments/:id',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid treatment ID' });
    const removed = await repo.deleteTreatment(id);
    if (!removed) return res.status(404).json({ error: 'Treatment not found' });

    await repo.logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'treatment',
      entityId: id,
      summary: `API deleted treatment #${id}`,
      oldValues: removed,
      ipAddress: getClientIp(req)
    });
    res.json({ deleted: true });
  })
);

// Invoices & Payments REST API
router.get(
  '/invoices',
  requireRoles('Admin', 'Receptionist'),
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
  requireRoles('Admin', 'Receptionist', 'Patient'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid invoice ID' });
    const invoice = await repo.getInvoiceById(id);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    if (req.user.role === 'Patient' && req.user.patient_id !== invoice.patient_id) {
      return res.status(403).json({ error: 'You can only view your own invoices.' });
    }
    res.json({ data: invoice });
  })
);

router.get(
  '/payments',
  requireRoles('Admin', 'Receptionist'),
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
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const treatmentId = parseId(req.params.treatmentId);
    if (!treatmentId) return res.status(400).json({ error: 'Invalid treatment ID' });
    const amount = Number(req.body?.amount || 0);
    if (Number.isNaN(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Payment amount must be greater than zero' });
    }
    const treatment = await repo.getTreatmentById(treatmentId);
    if (!treatment) return res.status(404).json({ error: 'Treatment not found' });

    const payment = await repo.recordPayment(treatmentId, req.body);
    const refreshed = await repo.getTreatmentById(treatmentId);
    if (treatment.patient_phone) {
      await sendPaymentReceiptWhatsApp({
        payment,
        patient: {
          id: treatment.patient_id,
          name: treatment.patient_name,
          phone: treatment.patient_phone
        },
        remainingBalance: refreshed ? Math.max(0, Number(refreshed.balance || 0)) : 0,
        sentBy: req.user.id
      });
    }

    await repo.logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'payment',
      entityId: payment.id,
      summary: `API recorded payment ${payment.receipt_number} (PKR ${payment.amount})`,
      newValues: payment,
      ipAddress: getClientIp(req)
    });
    res.status(201).json({ data: payment });
  })
);

router.delete(
  '/payments/:id',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid payment ID' });
    const removed = await repo.deletePayment(id);
    if (!removed) return res.status(404).json({ error: 'Payment not found' });

    await repo.logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'payment',
      entityId: id,
      summary: `API deleted payment ${removed.receipt_number}`,
      oldValues: removed,
      ipAddress: getClientIp(req)
    });
    res.json({ deleted: true });
  })
);

// Audit Log REST API (Admin only)
router.get(
  '/audit-logs',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const result = await repo.listAuditLogs({
      action: req.query.action || '',
      entityType: req.query.entity_type || '',
      userId: req.query.user_id || '',
      dateFrom: req.query.date_from || '',
      dateTo: req.query.date_to || '',
      q: req.query.q || '',
      limit: Math.min(100, Number(req.query.limit || 40)),
      offset: Math.max(0, Number(req.query.offset || 0))
    });
    res.json({ data: result.rows, total: result.total });
  })
);

// WhatsApp Logs REST API (Admin only)
router.get(
  '/whatsapp-logs',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const result = await repo.listWhatsAppLogs({
      status: req.query.status || '',
      templateName: req.query.template_name || '',
      q: req.query.q || '',
      limit: Math.min(100, Number(req.query.limit || 40)),
      offset: Math.max(0, Number(req.query.offset || 0))
    });
    res.json({ data: result.rows, total: result.total });
  })
);

router.post(
  '/whatsapp-logs/:id/retry',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid log ID' });
    const result = await retryWhatsAppLog(id, req.user.id);
    res.json(result);
  })
);

module.exports = router;
