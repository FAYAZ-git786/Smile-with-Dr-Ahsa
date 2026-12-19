const express = require('express');
const repo = require('../db/repository');
const { checkConnection } = require('../db/pool');
const { asyncHandler, todayISO } = require('../lib/formatters');

const router = express.Router();

function parseId(raw) {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

// Health check
router.get(
  '/health',
  asyncHandler(async (req, res) => {
    await checkConnection();
    res.json({
      status: 'ok',
      application: 'SmileCare',
      database: 'PostgreSQL'
    });
  })
);

// Dashboard
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const [stats, todayAppointments, recent] = await Promise.all([
      repo.getDashboardStats(),
      repo.getTodayAppointments(),
      repo.getRecentPayments(6)
    ]);
    res.render('dashboard', {
      activeNav: 'dashboard',
      stats,
      todayAppointments,
      recent
    });
  })
);

// Patients
router.get(
  '/patients',
  asyncHandler(async (req, res) => {
    const q = (req.query.q || '').trim();
    const patients = await repo.listPatients(q);
    res.render('patients', { activeNav: 'patients', patients, q });
  })
);

router.get(
  '/patients/add',
  asyncHandler(async (req, res) => {
    const suggestedCode = await repo.getNextPatientCode();
    res.render('patient_form', {
      activeNav: 'patients',
      patient: null,
      suggestedCode
    });
  })
);

router.post(
  '/patients/add',
  asyncHandler(async (req, res) => {
    const patient_code = (req.body.patient_code || '').trim().toUpperCase();
    const name = (req.body.name || '').trim();

    if (!patient_code || !name) {
      req.flash('error', 'Patient ID and patient name are required.');
      return res.redirect('/patients/add');
    }

    try {
      const patient = await repo.createPatient({
        patient_code,
        name,
        phone: (req.body.phone || '').trim(),
        email: (req.body.email || '').trim(),
        gender: (req.body.gender || '').trim(),
        date_of_birth: req.body.date_of_birth || null,
        address: (req.body.address || '').trim(),
        medical_alerts: (req.body.medical_alerts || '').trim(),
        notes: (req.body.notes || '').trim()
      });
      req.flash('success', `Patient ${patient.name} registered successfully.`);
      return res.redirect(`/patients/${patient.id}`);
    } catch (err) {
      if (err.code === '23505') {
        req.flash('error', 'That Patient ID already exists. Please choose a unique ID.');
        return res.redirect('/patients/add');
      }
      throw err;
    }
  })
);

router.get(
  '/patients/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const patient = await repo.getPatientById(id);
    if (!patient) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const [treatments, appointments, invoices] = await Promise.all([
      repo.listPatientTreatments(id),
      repo.listPatientAppointments(id),
      repo.listPatientInvoices(id)
    ]);

    res.render('patient_detail', {
      activeNav: 'patients',
      patient,
      treatments,
      appointments,
      invoices
    });
  })
);

router.get(
  '/patients/:id/edit',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const patient = await repo.getPatientById(id);
    if (!patient) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    res.render('patient_form', { activeNav: 'patients', patient, suggestedCode: patient.patient_code });
  })
);

router.post(
  '/patients/:id/edit',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const name = (req.body.name || '').trim();
    if (!name) {
      req.flash('error', 'Patient name is required.');
      return res.redirect(`/patients/${id}/edit`);
    }

    const updated = await repo.updatePatient(id, {
      name,
      phone: (req.body.phone || '').trim(),
      email: (req.body.email || '').trim(),
      gender: (req.body.gender || '').trim(),
      date_of_birth: req.body.date_of_birth || null,
      address: (req.body.address || '').trim(),
      medical_alerts: (req.body.medical_alerts || '').trim(),
      notes: (req.body.notes || '').trim()
    });
    if (!updated) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    req.flash('success', 'Patient details updated.');
    return res.redirect(`/patients/${id}`);
  })
);

router.post(
  '/patients/:id/delete',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    await repo.deletePatient(id);
    req.flash('success', 'Patient and all linked clinic records deleted.');
    return res.redirect('/patients');
  })
);

// Appointments
router.get(
  '/appointments',
  asyncHandler(async (req, res) => {
    const date = (req.query.date || '').trim();
    const status = (req.query.status || '').trim();
    const q = (req.query.q || '').trim();

    const appointments = await repo.listAppointments({ date, status, q });
    res.render('appointments', {
      activeNav: 'appointments',
      appointments,
      filters: { date, status, q }
    });
  })
);

router.get(
  '/appointments/add',
  asyncHandler(async (req, res) => {
    const [patients, catalog] = await Promise.all([
      repo.listPatients(''),
      repo.listCatalog(true)
    ]);
    res.render('appointment_form', {
      activeNav: 'appointments',
      patients,
      catalog,
      selectedPatientId: req.query.patient_id || '',
      today: todayISO()
    });
  })
);

router.post(
  '/appointments/add',
  asyncHandler(async (req, res) => {
    const patient_id = parseId(req.body.patient_id);
    const appointment_date = req.body.appointment_date;
    const appointment_time = req.body.appointment_time;
    const reason = (req.body.reason || '').trim();

    if (!patient_id || !appointment_date || !appointment_time || !reason) {
      req.flash('error', 'Patient, date, time, and visit reason are required.');
      return res.redirect('/appointments/add');
    }

    await repo.createAppointment({
      patient_id,
      catalog_id: req.body.catalog_id || null,
      appointment_date,
      appointment_time,
      doctor_name: req.body.doctor_name || 'Dr. Asha',
      reason,
      status: req.body.status || 'Scheduled',
      notes: (req.body.notes || '').trim()
    });

    req.flash('success', 'Appointment scheduled.');
    return res.redirect('/appointments');
  })
);

router.post(
  '/appointments/:id/status',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const status = req.body.status;
    if (!id || !status) {
      req.flash('error', 'Invalid appointment status update.');
      return res.redirect('/appointments');
    }
    await repo.updateAppointmentStatus(id, status);
    req.flash('success', `Appointment marked as ${status}.`);
    return res.redirect(req.get('Referer') || '/appointments');
  })
);

router.post(
  '/appointments/:id/delete',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (id) await repo.deleteAppointment(id);
    req.flash('success', 'Appointment removed.');
    return res.redirect('/appointments');
  })
);

// Treatment Catalog
router.get(
  '/catalog',
  asyncHandler(async (req, res) => {
    const services = await repo.listCatalog(false);
    res.render('catalog', { activeNav: 'catalog', services });
  })
);

router.get('/catalog/add', (req, res) => {
  res.render('catalog_form', { activeNav: 'catalog', service: null });
});

router.post(
  '/catalog/add',
  asyncHandler(async (req, res) => {
    const code = (req.body.code || '').trim().toUpperCase();
    const name = (req.body.name || '').trim();
    const default_fee = Number(req.body.default_fee || 0);
    const duration_minutes = Number(req.body.duration_minutes || 30);

    if (!code || !name || Number.isNaN(default_fee) || default_fee < 0) {
      req.flash('error', 'Valid service code, name, and non-negative fee are required.');
      return res.redirect('/catalog/add');
    }

    try {
      await repo.createCatalogItem({
        code,
        name,
        category: req.body.category || 'Dental',
        default_fee,
        duration_minutes: duration_minutes > 0 ? duration_minutes : 30,
        description: (req.body.description || '').trim(),
        is_active: req.body.is_active === 'on' || req.body.is_active === 'true'
      });
      req.flash('success', 'Service added to clinic catalog.');
      return res.redirect('/catalog');
    } catch (err) {
      if (err.code === '23505') {
        req.flash('error', 'Service code or name already exists.');
        return res.redirect('/catalog/add');
      }
      throw err;
    }
  })
);

router.get(
  '/catalog/:id/edit',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const service = id ? await repo.getCatalogItemById(id) : null;
    if (!service) return res.status(404).render('error', { title: 'Not Found', message: 'Service not found.' });
    res.render('catalog_form', { activeNav: 'catalog', service });
  })
);

router.post(
  '/catalog/:id/edit',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).render('error', { title: 'Not Found', message: 'Service not found.' });

    const code = (req.body.code || '').trim().toUpperCase();
    const name = (req.body.name || '').trim();
    const default_fee = Number(req.body.default_fee || 0);
    const duration_minutes = Number(req.body.duration_minutes || 30);

    if (!code || !name || Number.isNaN(default_fee) || default_fee < 0) {
      req.flash('error', 'Valid service code, name, and non-negative fee are required.');
      return res.redirect(`/catalog/${id}/edit`);
    }

    try {
      await repo.updateCatalogItem(id, {
        code,
        name,
        category: req.body.category || 'Dental',
        default_fee,
        duration_minutes: duration_minutes > 0 ? duration_minutes : 30,
        description: (req.body.description || '').trim(),
        is_active: req.body.is_active === 'on'
      });
      req.flash('success', 'Catalog service updated.');
      return res.redirect('/catalog');
    } catch (err) {
      if (err.code === '23505') {
        req.flash('error', 'Service code or name already exists.');
        return res.redirect(`/catalog/${id}/edit`);
      }
      throw err;
    }
  })
);

router.post(
  '/catalog/:id/delete',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (id) await repo.deleteCatalogItem(id);
    req.flash('success', 'Service deleted from catalog.');
    return res.redirect('/catalog');
  })
);

// Patient Treatments
router.get(
  '/treatments/add/:patientId',
  asyncHandler(async (req, res) => {
    const patientId = parseId(req.params.patientId);
    const patient = patientId ? await repo.getPatientById(patientId) : null;
    if (!patient) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const catalog = await repo.listCatalog(true);
    res.render('treatment_form', {
      activeNav: 'patients',
      patient,
      treatment: null,
      catalog,
      today: todayISO()
    });
  })
);

router.post(
  '/treatments/add/:patientId',
  asyncHandler(async (req, res) => {
    const patientId = parseId(req.params.patientId);
    const patient = patientId ? await repo.getPatientById(patientId) : null;
    if (!patient) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const treatment_name = (req.body.treatment_name || '').trim();
    const agreed_fee = Number(req.body.agreed_fee || 0);
    const discount = Number(req.body.discount || 0);

    if (!treatment_name || Number.isNaN(agreed_fee) || agreed_fee < 0 || discount < 0 || discount > agreed_fee) {
      req.flash('error', 'Enter a valid treatment name, non-negative fee, and discount not exceeding the fee.');
      return res.redirect(`/treatments/add/${patientId}`);
    }

    const { invoice } = await repo.createTreatment(patientId, {
      catalog_id: req.body.catalog_id || null,
      treatment_name,
      agreed_fee,
      discount,
      start_date: req.body.start_date || todayISO(),
      status: req.body.status || 'Ongoing',
      notes: (req.body.notes || '').trim()
    });

    req.flash('success', `Treatment added and invoice ${invoice.invoice_number} generated.`);
    return res.redirect(`/patients/${patientId}`);
  })
);

router.get(
  '/treatments/:id/edit',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const treatment = id ? await repo.getTreatmentById(id) : null;
    if (!treatment) return res.status(404).render('error', { title: 'Not Found', message: 'Treatment not found.' });

    const [patient, catalog] = await Promise.all([
      repo.getPatientById(treatment.patient_id),
      repo.listCatalog(true)
    ]);

    res.render('treatment_form', {
      activeNav: 'patients',
      patient,
      treatment,
      catalog,
      today: todayISO()
    });
  })
);

router.post(
  '/treatments/:id/edit',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const existing = id ? await repo.getTreatmentById(id) : null;
    if (!existing) return res.status(404).render('error', { title: 'Not Found', message: 'Treatment not found.' });

    const treatment_name = (req.body.treatment_name || '').trim();
    const agreed_fee = Number(req.body.agreed_fee || 0);
    const discount = Number(req.body.discount || 0);

    if (!treatment_name || Number.isNaN(agreed_fee) || agreed_fee < 0 || discount < 0 || discount > agreed_fee) {
      req.flash('error', 'Enter valid treatment details, fee, and discount.');
      return res.redirect(`/treatments/${id}/edit`);
    }

    await repo.updateTreatment(id, {
      treatment_name,
      agreed_fee,
      discount,
      start_date: req.body.start_date || todayISO(),
      status: req.body.status || 'Ongoing',
      notes: (req.body.notes || '').trim()
    });

    req.flash('success', 'Treatment plan and linked invoice updated.');
    return res.redirect(`/patients/${existing.patient_id}`);
  })
);

router.post(
  '/treatments/:id/delete',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const existing = id ? await repo.getTreatmentById(id) : null;
    if (!existing) return res.status(404).render('error', { title: 'Not Found', message: 'Treatment not found.' });

    await repo.deleteTreatment(id);
    req.flash('success', 'Treatment plan removed.');
    return res.redirect(`/patients/${existing.patient_id}`);
  })
);

// Invoices
router.get(
  '/invoices',
  asyncHandler(async (req, res) => {
    const status = (req.query.status || '').trim();
    const q = (req.query.q || '').trim();
    const invoices = await repo.listInvoices({ status, q });
    res.render('invoices', { activeNav: 'invoices', invoices, filters: { status, q } });
  })
);

router.get(
  '/invoices/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const invoice = id ? await repo.getInvoiceById(id) : null;
    if (!invoice) return res.status(404).render('error', { title: 'Not Found', message: 'Invoice not found.' });
    res.render('invoice_detail', { activeNav: 'invoices', invoice });
  })
);

// Payments & Receipts
router.get(
  '/payments',
  asyncHandler(async (req, res) => {
    const q = (req.query.q || '').trim();
    const method = (req.query.method || '').trim();
    const payments = await repo.listPayments({ q, method });
    res.render('payments', { activeNav: 'payments', payments, filters: { q, method } });
  })
);

router.get(
  '/payments/add/:treatmentId',
  asyncHandler(async (req, res) => {
    const treatmentId = parseId(req.params.treatmentId);
    const treatment = treatmentId ? await repo.getTreatmentById(treatmentId) : null;
    if (!treatment) return res.status(404).render('error', { title: 'Not Found', message: 'Treatment not found.' });

    const history = await repo.listTreatmentPayments(treatmentId);
    res.render('payment_form', {
      activeNav: 'payments',
      treatment,
      history,
      today: todayISO()
    });
  })
);

router.post(
  '/payments/add/:treatmentId',
  asyncHandler(async (req, res) => {
    const treatmentId = parseId(req.params.treatmentId);
    const treatment = treatmentId ? await repo.getTreatmentById(treatmentId) : null;
    if (!treatment) return res.status(404).render('error', { title: 'Not Found', message: 'Treatment not found.' });

    const amount = Number(req.body.amount || 0);
    if (Number.isNaN(amount) || amount <= 0) {
      req.flash('error', 'Payment amount must be greater than zero.');
      return res.redirect(`/payments/add/${treatmentId}`);
    }

    const payment = await repo.recordPayment(treatmentId, {
      invoice_id: treatment.invoice_id,
      amount,
      payment_date: req.body.payment_date || todayISO(),
      method: req.body.method || 'Cash',
      reference_no: (req.body.reference_no || '').trim(),
      note: (req.body.note || '').trim()
    });

    req.flash('success', `Payment recorded (${payment.receipt_number}).`);
    return res.redirect(`/payments/${payment.id}/receipt`);
  })
);

router.get(
  '/payments/:id/receipt',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const payment = id ? await repo.getPaymentById(id) : null;
    if (!payment) return res.status(404).render('error', { title: 'Not Found', message: 'Receipt not found.' });
    res.render('receipt', { activeNav: 'payments', payment });
  })
);

router.post(
  '/payments/:id/delete',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const payment = id ? await repo.getPaymentById(id) : null;
    if (!payment) return res.status(404).render('error', { title: 'Not Found', message: 'Payment not found.' });

    await repo.deletePayment(id);
    req.flash('success', `Receipt ${payment.receipt_number} deleted and invoice balance updated.`);
    return res.redirect(`/patients/${payment.patient_id}`);
  })
);

module.exports = router;
