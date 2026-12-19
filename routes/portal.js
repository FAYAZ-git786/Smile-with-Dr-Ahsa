const express = require('express');
const repo = require('../db/repository');
const { asyncHandler, todayISO } = require('../lib/formatters');
const { generateInvoicePdfBuffer } = require('../lib/pdf');
const { sendAppointmentConfirmationWhatsApp } = require('../lib/whatsapp');
const { requireRoles, getClientIp } = require('../lib/middleware');

const router = express.Router();

function parseId(raw) {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

router.use(requireRoles('Patient'));

router.get(
  '/',
  asyncHandler(async (req, res) => {
    if (!req.user.patient_id) {
      return res.render('portal_dashboard', {
        activeNav: 'portal',
        patient: null,
        appointments: [],
        treatments: [],
        invoices: [],
        payments: []
      });
    }

    const [patient, appointments, treatments, invoices, payments] = await Promise.all([
      repo.getPatientById(req.user.patient_id),
      repo.listPatientAppointments(req.user.patient_id),
      repo.listPatientTreatments(req.user.patient_id),
      repo.listPatientInvoices(req.user.patient_id),
      repo.listPatientPayments(req.user.patient_id)
    ]);

    res.render('portal_dashboard', {
      activeNav: 'portal',
      patient,
      appointments,
      treatments,
      invoices,
      payments
    });
  })
);

router.get(
  '/book',
  asyncHandler(async (req, res) => {
    if (!req.user.patient_id) {
      req.flash('error', 'Your account is not linked to a patient record yet. Contact clinic reception.');
      return res.redirect('/portal');
    }

    const [catalog, doctors] = await Promise.all([
      repo.listCatalog(true),
      repo.listDoctors()
    ]);

    res.render('portal_book', {
      activeNav: 'portal_book',
      catalog,
      doctors,
      today: todayISO()
    });
  })
);

router.post(
  '/book',
  asyncHandler(async (req, res) => {
    if (!req.user.patient_id) {
      req.flash('error', 'Your account is not linked to a patient record yet.');
      return res.redirect('/portal');
    }

    const appointment_date = req.body.appointment_date;
    const appointment_time = req.body.appointment_time;
    const reason = (req.body.reason || '').trim();

    if (!appointment_date || !appointment_time || !reason) {
      req.flash('error', 'Please select appointment date, time, and visit reason.');
      return res.redirect('/portal/book');
    }

    if (appointment_date < todayISO()) {
      req.flash('error', 'Appointment date cannot be in the past.');
      return res.redirect('/portal/book');
    }

    const [patient, created] = await Promise.all([
      repo.getPatientById(req.user.patient_id),
      repo.createAppointment({
        patient_id: req.user.patient_id,
        catalog_id: req.body.catalog_id || null,
        doctor_id: req.body.doctor_id || null,
        appointment_date,
        appointment_time,
        doctor_name: req.body.doctor_name || 'Dr. Asha',
        reason,
        status: 'Scheduled',
        notes: (req.body.notes || '').trim()
      })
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
      summary: `Patient ${req.user.full_name} booked appointment #${created.id} (Token #${created.token_number}) on ${appointment_date} at ${appointment_time}`,
      newValues: created,
      ipAddress: getClientIp(req)
    });

    req.flash('success', `Appointment booked for ${appointment_date} at ${appointment_time} (Token #${created.token_number}).`);
    return res.redirect('/portal');
  })
);

router.post(
  '/appointments/:id/cancel',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id || !req.user.patient_id) {
      req.flash('error', 'Appointment not found.');
      return res.redirect('/portal');
    }

    const cancelled = await repo.cancelPatientAppointment(id, req.user.patient_id);
    if (!cancelled) {
      req.flash('error', 'Only your own upcoming Scheduled/Confirmed appointments can be cancelled.');
      return res.redirect('/portal');
    }

    await repo.logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'appointment',
      entityId: id,
      summary: `Patient ${req.user.full_name} cancelled appointment #${id}`,
      newValues: { status: 'Cancelled' },
      ipAddress: getClientIp(req)
    });

    req.flash('success', 'Your appointment has been cancelled.');
    return res.redirect('/portal');
  })
);

router.get(
  '/profile',
  asyncHandler(async (req, res) => {
    if (!req.user.patient_id) {
      req.flash('error', 'Patient record not linked.');
      return res.redirect('/portal');
    }
    const patient = await repo.getPatientById(req.user.patient_id);
    res.render('portal_profile', {
      activeNav: 'portal_profile',
      patient
    });
  })
);

router.post(
  '/profile',
  asyncHandler(async (req, res) => {
    if (!req.user.patient_id) {
      req.flash('error', 'Patient record not linked.');
      return res.redirect('/portal');
    }

    const name = (req.body.name || '').trim();
    if (!name) {
      req.flash('error', 'Full name is required.');
      return res.redirect('/portal/profile');
    }

    try {
      const existing = await repo.getPatientById(req.user.patient_id);
      const updated = await repo.updatePatientSelfProfile(req.user.patient_id, req.user.id, {
        name,
        email: (req.body.email || '').trim().toLowerCase(),
        cnic: (req.body.cnic || '').trim(),
        gender: (req.body.gender || '').trim(),
        date_of_birth: req.body.date_of_birth || null,
        address: (req.body.address || '').trim()
      });

      await repo.logAudit({
        user: req.user,
        action: 'UPDATE',
        entityType: 'patient',
        entityId: req.user.patient_id,
        summary: `Patient ${updated.name} updated their portal profile`,
        oldValues: existing,
        newValues: updated,
        ipAddress: getClientIp(req)
      });

      req.flash('success', 'Profile updated successfully.');
      return res.redirect('/portal/profile');
    } catch (err) {
      req.flash('error', err.message || 'Could not update profile.');
      return res.redirect('/portal/profile');
    }
  })
);

router.get(
  '/invoices/:id',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const invoice = id ? await repo.getInvoiceById(id) : null;
    if (!invoice) {
      return res.status(404).render('error', { title: 'Not Found', message: 'Invoice not found.' });
    }
    if (!req.user.patient_id || invoice.patient_id !== req.user.patient_id) {
      return res.status(403).render('error', { title: 'Access Denied', message: 'You can only view your own invoices.' });
    }
    res.render('invoice_detail', { activeNav: 'portal', invoice });
  })
);

router.get(
  '/invoices/:id/pdf',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const invoice = id ? await repo.getInvoiceById(id) : null;
    if (!invoice) {
      return res.status(404).render('error', { title: 'Not Found', message: 'Invoice not found.' });
    }
    if (!req.user.patient_id || invoice.patient_id !== req.user.patient_id) {
      return res.status(403).render('error', { title: 'Access Denied', message: 'You can only download your own invoices.' });
    }
    const pdfBuffer = await generateInvoicePdfBuffer(invoice);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${invoice.invoice_number}.pdf"`);
    res.send(pdfBuffer);
  })
);

router.get(
  '/payments/:id/receipt',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const payment = id ? await repo.getPaymentById(id) : null;
    if (!payment) {
      return res.status(404).render('error', { title: 'Not Found', message: 'Receipt not found.' });
    }
    if (!req.user.patient_id || payment.patient_id !== req.user.patient_id) {
      return res.status(403).render('error', { title: 'Access Denied', message: 'You can only view your own receipts.' });
    }
    res.render('receipt', { activeNav: 'portal', payment });
  })
);

module.exports = router;
