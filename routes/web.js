const express = require('express');
const repo = require('../db/repository');
const { checkConnection } = require('../db/pool');
const { asyncHandler, todayISO, formatPhone } = require('../lib/formatters');
const { normalizePakistaniPhone } = require('../lib/phone');
const { normalizeCNIC } = require('../lib/cnic');
const { hashPassword, generateTempPassword } = require('../lib/security');
const { verifyInvoiceToken, generateInvoicePdfBuffer } = require('../lib/pdf');
const {
  sendWalkInCredentialsWhatsApp,
  sendAppointmentConfirmationWhatsApp,
  sendTurnAlertWhatsApp,
  sendInvoiceBillWhatsApp,
  sendPaymentReceiptWhatsApp,
  retryWhatsAppLog,
  buildWhatsAppWebUrl,
  buildWhatsAppBrowserUrl
} = require('../lib/whatsapp');
const { runDailyReminders } = require('../lib/scheduler');
const { requireAuth, requireRoles, getClientIp } = require('../lib/middleware');

const router = express.Router();

function parseId(raw) {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function waFlashAction(wa, label) {
  if (!wa || wa.mode !== 'web_free' || !wa.waUrl) return null;
  return { url: wa.waUrl, browserUrl: wa.waBrowserUrl || null, label, external: true };
}

function isDoctorOwner(appointment, user) {
  if (!appointment || !user) return false;
  if (appointment.doctor_id && appointment.doctor_id === user.id) return true;
  return String(appointment.doctor_name || '').trim().toLowerCase() === String(user.full_name || '').trim().toLowerCase();
}

// Public Health Check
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

// Signed public Invoice PDF link (used as document attachment URL for Meta WhatsApp Cloud API)
router.get(
  '/public/invoices/:id/pdf',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const token = (req.query.token || '').trim();
    const invoice = id ? await repo.getInvoiceById(id) : null;
    if (!invoice || !verifyInvoiceToken(invoice.id, invoice.invoice_number, token)) {
      return res.status(403).send('Invalid or expired invoice PDF link.');
    }
    const pdfBuffer = await generateInvoicePdfBuffer(invoice);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${invoice.invoice_number}.pdf"`);
    res.send(pdfBuffer);
  })
);

// Public Landing Page
router.get(
  '/landing',
  asyncHandler(async (req, res) => {
    const services = await repo.listCatalog(true);
    res.render('landing', {
      pageTitle: 'Smile With Dr. Asha Dental & Skin Clinic',
      services
    });
  })
);

// Root: Public Landing when logged out, Role Home when logged in
router.get(
  '/',
  asyncHandler(async (req, res) => {
    if (!req.user) {
      const services = await repo.listCatalog(true);
      return res.render('landing', {
        pageTitle: 'Smile With Dr. Asha Dental & Skin Clinic',
        services
      });
    }

    if (req.user.role === 'Patient') {
      return res.redirect('/portal');
    }

    const isDoctor = req.user.role === 'Doctor';
    const [stats, todayAppointments, recent] = await Promise.all([
      repo.getDashboardStats(isDoctor ? req.user : null),
      repo.getTodayAppointments(isDoctor ? req.user : null),
      isDoctor ? Promise.resolve([]) : repo.getRecentPayments(6)
    ]);

    return res.render('dashboard', {
      activeNav: 'dashboard',
      stats,
      todayAppointments,
      recent
    });
  })
);

router.get('/dashboard', requireAuth, (req, res) => {
  if (req.user.role === 'Patient') return res.redirect('/portal');
  return res.redirect('/');
});

// Patients
router.get(
  '/patients',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const q = (req.query.q || '').trim();
    const patients = await repo.listPatients(q);
    res.render('patients', { activeNav: 'patients', patients, q });
  })
);

router.get(
  '/patients/add',
  requireRoles('Admin', 'Receptionist'),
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
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const patient_code = (req.body.patient_code || '').trim().toUpperCase();
    const name = (req.body.name || '').trim();
    const create_account = req.body.create_account === 'on';

    if (!patient_code || !name) {
      req.flash('error', 'Patient ID and patient name are required.');
      return res.redirect('/patients/add');
    }

    let normalizedPhone = null;
    let normalizedCnic = null;
    try {
      normalizedPhone = normalizePakistaniPhone(req.body.phone, { required: create_account });
      normalizedCnic = normalizeCNIC(req.body.cnic);
    } catch (err) {
      req.flash('error', err.message);
      return res.redirect('/patients/add');
    }

    try {
      const tempPassword = create_account ? generateTempPassword(10) : null;
      const password_hash = tempPassword ? await hashPassword(tempPassword) : null;

      const { patient, user } = await repo.createWalkInPatientWithAccount({
        patient_code,
        name,
        phone: normalizedPhone,
        cnic: normalizedCnic,
        email: (req.body.email || '').trim().toLowerCase(),
        gender: (req.body.gender || '').trim(),
        date_of_birth: req.body.date_of_birth || null,
        address: (req.body.address || '').trim(),
        medical_alerts: (req.body.medical_alerts || '').trim(),
        notes: (req.body.notes || '').trim(),
        create_account,
        password_hash
      });

      await repo.logAudit({
        user: req.user,
        action: 'CREATE',
        entityType: 'patient',
        entityId: patient.id,
        summary: `Registered walk-in patient ${patient.name} (${patient.patient_code})${user ? ' with portal account' : ''}`,
        newValues: { patient, portal_user_id: user ? user.id : null },
        ipAddress: getClientIp(req)
      });

      if (user && tempPassword) {
        const wa = await sendWalkInCredentialsWhatsApp({
          patientId: patient.id,
          phone: user.phone,
          patientName: patient.name,
          tempPassword,
          sentBy: req.user.id
        });

        if (wa.mode === 'web_free' && wa.waUrl) {
          req.flash(
            'success',
            `Patient ${patient.name} registered! Portal login: ${formatPhone(user.phone)} | Temp password: ${tempPassword}.`,
            waFlashAction(wa, 'Send Login via WhatsApp Web (Free) →')
          );
        } else if (wa.ok) {
          req.flash('success', `Patient ${patient.name} registered and portal credentials sent via WhatsApp to ${formatPhone(user.phone)}.`);
        } else if (process.env.WHATSAPP_OTP_PREVIEW === 'true') {
          req.flash('success', `Patient ${patient.name} registered! Portal login: ${formatPhone(user.phone)} | Temp password: ${tempPassword}.`);
        } else {
          req.flash('success', `Patient ${patient.name} registered with portal account (temporary password: ${tempPassword}).`);
        }
      } else {
        req.flash('success', `Patient ${patient.name} registered successfully.`);
      }

      return res.redirect(`/patients/${patient.id}`);
    } catch (err) {
      if (err.code === 'DUPLICATE_MOBILE' || err.code === '23505') {
        req.flash('error', err.message || 'Patient ID, mobile number, or CNIC already exists.');
        return res.redirect('/patients/add');
      }
      req.flash('error', err.message || 'Could not register patient.');
      return res.redirect('/patients/add');
    }
  })
);

router.post(
  '/patients/:id/create-account',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    try {
      const tempPassword = generateTempPassword(10);
      const passwordHash = await hashPassword(tempPassword);
      const { patient, user } = await repo.createAccountForExistingPatient(id, passwordHash);

      await repo.logAudit({
        user: req.user,
        action: 'CREATE',
        entityType: 'user',
        entityId: user.id,
        summary: `Issued walk-in portal account for existing patient ${patient.name} (${patient.patient_code})`,
        newValues: user,
        ipAddress: getClientIp(req)
      });

      const wa = await sendWalkInCredentialsWhatsApp({
        patientId: patient.id,
        phone: user.phone,
        patientName: patient.name,
        tempPassword,
        sentBy: req.user.id
      });

      if (wa.mode === 'web_free' && wa.waUrl) {
        req.flash(
          'success',
          `Portal account created for ${formatPhone(user.phone)}. Temporary password: ${tempPassword}.`,
          waFlashAction(wa, 'Send Login via WhatsApp Web (Free) →')
        );
      } else if (wa.ok) {
        req.flash('success', `Portal account created and temporary password sent on WhatsApp to ${formatPhone(user.phone)}.`);
      } else {
        req.flash('success', `Portal account created for ${formatPhone(user.phone)}. Temporary password: ${tempPassword}.`);
      }
    } catch (err) {
      req.flash('error', err.message || 'Could not create portal account.');
    }

    return res.redirect(`/patients/${id}`);
  })
);

router.get(
  '/patients/:id',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const patient = await repo.getPatientById(id);
    if (!patient) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const isDoctor = req.user.role === 'Doctor';
    const [treatments, appointments, invoices, portalAccount] = await Promise.all([
      repo.listPatientTreatments(id),
      repo.listPatientAppointments(id),
      isDoctor ? Promise.resolve([]) : repo.listPatientInvoices(id),
      repo.getUserByPatientId(id)
    ]);

    res.render('patient_detail', {
      activeNav: 'patients',
      patient,
      treatments,
      appointments,
      invoices,
      portalAccount
    });
  })
);

router.get(
  '/patients/:id/edit',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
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
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const existing = await repo.getPatientById(id);
    if (!existing) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const name = (req.body.name || '').trim();
    if (!name) {
      req.flash('error', 'Patient name is required.');
      return res.redirect(`/patients/${id}/edit`);
    }

    let normalizedPhone = null;
    let normalizedCnic = null;
    try {
      normalizedPhone = normalizePakistaniPhone(req.body.phone);
      normalizedCnic = normalizeCNIC(req.body.cnic);
    } catch (err) {
      req.flash('error', err.message);
      return res.redirect(`/patients/${id}/edit`);
    }

    let updated;
    try {
      updated = await repo.updatePatient(id, {
        name,
        phone: normalizedPhone,
        cnic: normalizedCnic,
        email: (req.body.email || '').trim().toLowerCase(),
        gender: (req.body.gender || '').trim(),
        date_of_birth: req.body.date_of_birth || null,
        address: (req.body.address || '').trim(),
        medical_alerts: (req.body.medical_alerts || '').trim(),
        notes: (req.body.notes || '').trim()
      });
    } catch (err) {
      if (err.code === '23505') {
        req.flash('error', 'Mobile number or CNIC is already assigned to another patient.');
        return res.redirect(`/patients/${id}/edit`);
      }
      throw err;
    }

    await repo.logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'patient',
      entityId: id,
      summary: `Updated patient ${updated.name} (${updated.patient_code})`,
      oldValues: existing,
      newValues: updated,
      ipAddress: getClientIp(req)
    });

    req.flash('success', 'Patient details updated.');
    return res.redirect(`/patients/${id}`);
  })
);

router.post(
  '/patients/:id/delete',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).render('error', { title: 'Not Found', message: 'Patient not found.' });

    const deleted = await repo.deletePatient(id);
    if (deleted) {
      await repo.logAudit({
        user: req.user,
        action: 'DELETE',
        entityType: 'patient',
        entityId: id,
        summary: `Deleted patient ${deleted.name} (${deleted.patient_code})`,
        oldValues: deleted,
        ipAddress: getClientIp(req)
      });
    }

    req.flash('success', 'Patient and all linked clinic records deleted.');
    return res.redirect('/patients');
  })
);

// Appointments
router.get(
  '/appointments',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const date = (req.query.date || '').trim();
    const status = (req.query.status || '').trim();
    const q = (req.query.q || '').trim();

    const appointments = await repo.listAppointments({
      date,
      status,
      q,
      doctorUser: req.user.role === 'Doctor' ? req.user : null
    });

    res.render('appointments', {
      activeNav: 'appointments',
      appointments,
      filters: { date, status, q }
    });
  })
);

router.get(
  '/appointments/add',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const [patients, catalog, doctors] = await Promise.all([
      repo.listPatients(''),
      repo.listCatalog(true),
      repo.listDoctors()
    ]);
    res.render('appointment_form', {
      activeNav: 'appointments',
      patients,
      catalog,
      doctors,
      selectedPatientId: req.query.patient_id || '',
      today: todayISO()
    });
  })
);

router.post(
  '/appointments/add',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const patient_id = parseId(req.body.patient_id);
    const appointment_date = req.body.appointment_date;
    const appointment_time = req.body.appointment_time;
    const reason = (req.body.reason || '').trim();

    if (!patient_id || !appointment_date || !appointment_time || !reason) {
      req.flash('error', 'Patient, date, time, and visit reason are required.');
      return res.redirect('/appointments/add');
    }

    const [patient, created] = await Promise.all([
      repo.getPatientById(patient_id),
      repo.createAppointment({
        patient_id,
        catalog_id: req.body.catalog_id || null,
        doctor_id: req.body.doctor_id || null,
        appointment_date,
        appointment_time,
        doctor_name: req.body.doctor_name || 'Dr. Asha',
        reason,
        status: req.body.status || 'Scheduled',
        notes: (req.body.notes || '').trim()
      })
    ]);

    let waConfirm = null;
    if (patient && patient.phone) {
      waConfirm = await sendAppointmentConfirmationWhatsApp({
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
      summary: `Booked appointment #${created.id} (Token #${created.token_number}) for patient #${patient_id} on ${appointment_date} at ${appointment_time}`,
      newValues: created,
      ipAddress: getClientIp(req)
    });

    req.flash(
      'success',
      `Appointment scheduled (Token #${created.token_number}).`,
      waFlashAction(waConfirm, 'Send Confirmation on WhatsApp (Free) →')
    );
    return res.redirect('/appointments');
  })
);

router.post(
  '/appointments/:id/status',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const status = req.body.status;
    if (!id || !status) {
      req.flash('error', 'Invalid appointment status update.');
      return res.redirect('/appointments');
    }

    const existing = await repo.getAppointmentById(id);
    if (!existing) {
      return res.status(404).render('error', { title: 'Not Found', message: 'Appointment not found.' });
    }
    if (req.user.role === 'Doctor' && !isDoctorOwner(existing, req.user)) {
      return res.status(403).render('error', { title: 'Access Denied', message: 'You can only update your own appointments.' });
    }

    const result = await repo.updateAppointmentStatus(id, status);
    const updated = result.updated;

    await repo.logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'appointment',
      entityId: id,
      summary: `Updated appointment #${id} (${existing.patient_name}) status from ${existing.status} to ${status}`,
      oldValues: { status: existing.status },
      newValues: { status: updated.status },
      ipAddress: getClientIp(req)
    });

    let flashMsg = `Appointment marked as ${status}.`;
    let flashAction = null;
    if (result.turnAlertTarget) {
      const target = result.turnAlertTarget;
      const wa = await sendTurnAlertWhatsApp({
        appointment: target,
        patient: { id: target.patient_id, name: target.patient_name, phone: target.patient_phone },
        sentBy: req.user.id
      });
      if (wa.mode === 'web_free' && wa.waUrl) {
        flashMsg += ` Token #${target.token_number} (${target.patient_name}) is 2nd in queue — click to send free WhatsApp alert:`;
        flashAction = waFlashAction(wa, `Notify Token #${target.token_number} on WhatsApp (Free) →`);
      } else {
        flashMsg += wa.ok
          ? ` Auto turn alert sent to Token #${target.token_number} (${target.patient_name}).`
          : ` Auto turn alert logged for Token #${target.token_number} (${target.patient_name}).`;
      }
    }

    req.flash('success', flashMsg, flashAction);
    return res.redirect(req.get('Referer') || '/appointments');
  })
);

router.post(
  '/appointments/:id/notify',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const appt = id ? await repo.getAppointmentById(id) : null;
    if (!appt) {
      return res.status(404).render('error', { title: 'Not Found', message: 'Appointment not found.' });
    }
    if (req.user.role === 'Doctor' && !isDoctorOwner(appt, req.user)) {
      return res.status(403).render('error', { title: 'Access Denied', message: 'You can only notify your own appointments.' });
    }
    if (!appt.patient_phone) {
      req.flash('error', `Cannot send turn alert: ${appt.patient_name} has no mobile number on file.`);
      return res.redirect(req.get('Referer') || '/');
    }

    const wa = await sendTurnAlertWhatsApp({
      appointment: appt,
      patient: { id: appt.patient_id, name: appt.patient_name, phone: appt.patient_phone },
      sentBy: req.user.id
    });
    await repo.markAppointmentTurnNotified(appt.id);

    await repo.logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'appointment',
      entityId: appt.id,
      summary: `Sent manual WhatsApp turn alert to ${appt.patient_name} (Token #${appt.token_number || '-'})`,
      newValues: { turn_notified: true, whatsapp_status: wa.status },
      ipAddress: getClientIp(req)
    });

    if (req.body.open_wa === '1') {
      const targetUrl = req.body.wa_target === 'web' ? wa.waBrowserUrl : wa.waUrl;
      if (targetUrl) {
        return res.redirect(targetUrl);
      }
    }

    if (wa.mode === 'web_free' && wa.waUrl) {
      req.flash(
        'success',
        `Turn alert prepared for ${appt.patient_name} (Token #${appt.token_number || '-'}).`,
        waFlashAction(wa, 'Open WhatsApp Web to Send (Free) →')
      );
    } else if (wa.ok) {
      req.flash('success', `Turn alert sent on WhatsApp to ${appt.patient_name} (Token #${appt.token_number || '-'}).`);
    } else {
      req.flash('error', `Turn alert logged (${wa.status}): ${wa.error || 'WhatsApp delivery not active yet.'}`);
    }
    return res.redirect(req.get('Referer') || '/');
  })
);

router.post(
  '/appointments/:id/delete',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const deleted = id ? await repo.deleteAppointment(id) : null;
    if (deleted) {
      await repo.logAudit({
        user: req.user,
        action: 'DELETE',
        entityType: 'appointment',
        entityId: id,
        summary: `Deleted appointment #${id} on ${deleted.appointment_date}`,
        oldValues: deleted,
        ipAddress: getClientIp(req)
      });
    }
    req.flash('success', 'Appointment removed.');
    return res.redirect('/appointments');
  })
);

// Treatment Catalog
router.get(
  '/catalog',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const services = await repo.listCatalog(false);
    res.render('catalog', { activeNav: 'catalog', services });
  })
);

router.get('/catalog/add', requireRoles('Admin'), (req, res) => {
  res.render('catalog_form', { activeNav: 'catalog', service: null });
});

router.post(
  '/catalog/add',
  requireRoles('Admin'),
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
      const created = await repo.createCatalogItem({
        code,
        name,
        category: req.body.category || 'Dental',
        default_fee,
        duration_minutes: duration_minutes > 0 ? duration_minutes : 30,
        description: (req.body.description || '').trim(),
        is_active: req.body.is_active === 'on' || req.body.is_active === 'true'
      });

      await repo.logAudit({
        user: req.user,
        action: 'CREATE',
        entityType: 'catalog',
        entityId: created.id,
        summary: `Added catalog service ${created.name} (${created.code})`,
        newValues: created,
        ipAddress: getClientIp(req)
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
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const service = id ? await repo.getCatalogItemById(id) : null;
    if (!service) return res.status(404).render('error', { title: 'Not Found', message: 'Service not found.' });
    res.render('catalog_form', { activeNav: 'catalog', service });
  })
);

router.post(
  '/catalog/:id/edit',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const existing = id ? await repo.getCatalogItemById(id) : null;
    if (!existing) return res.status(404).render('error', { title: 'Not Found', message: 'Service not found.' });

    const code = (req.body.code || '').trim().toUpperCase();
    const name = (req.body.name || '').trim();
    const default_fee = Number(req.body.default_fee || 0);
    const duration_minutes = Number(req.body.duration_minutes || 30);

    if (!code || !name || Number.isNaN(default_fee) || default_fee < 0) {
      req.flash('error', 'Valid service code, name, and non-negative fee are required.');
      return res.redirect(`/catalog/${id}/edit`);
    }

    try {
      const updated = await repo.updateCatalogItem(id, {
        code,
        name,
        category: req.body.category || 'Dental',
        default_fee,
        duration_minutes: duration_minutes > 0 ? duration_minutes : 30,
        description: (req.body.description || '').trim(),
        is_active: req.body.is_active === 'on'
      });

      await repo.logAudit({
        user: req.user,
        action: 'UPDATE',
        entityType: 'catalog',
        entityId: id,
        summary: `Updated catalog service ${updated.name} (${updated.code})`,
        oldValues: existing,
        newValues: updated,
        ipAddress: getClientIp(req)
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
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const deleted = id ? await repo.deleteCatalogItem(id) : null;
    if (deleted) {
      await repo.logAudit({
        user: req.user,
        action: 'DELETE',
        entityType: 'catalog',
        entityId: id,
        summary: `Deleted catalog service ${deleted.name} (${deleted.code})`,
        oldValues: deleted,
        ipAddress: getClientIp(req)
      });
    }
    req.flash('success', 'Service deleted from catalog.');
    return res.redirect('/catalog');
  })
);

// Patient Treatments
router.get(
  '/treatments/add/:patientId',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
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
  requireRoles('Admin', 'Doctor', 'Receptionist'),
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

    const { treatment, invoice } = await repo.createTreatment(patientId, {
      catalog_id: req.body.catalog_id || null,
      doctor_id: req.user.role === 'Doctor' ? req.user.id : null,
      treatment_name,
      agreed_fee,
      discount,
      start_date: req.body.start_date || todayISO(),
      due_date: req.body.due_date || null,
      status: req.body.status || 'Ongoing',
      notes: (req.body.notes || '').trim()
    });

    let waInvoice = null;
    if (patient.phone) {
      waInvoice = await sendInvoiceBillWhatsApp({
        invoice: { ...invoice, paid_amount: 0, balance_due: invoice.total_amount },
        patient,
        sentBy: req.user.id
      });
    }

    await repo.logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'treatment',
      entityId: treatment.id,
      summary: `Created treatment "${treatment.treatment_name}" for ${patient.name} (${patient.patient_code})`,
      newValues: treatment,
      ipAddress: getClientIp(req)
    });

    await repo.logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'invoice',
      entityId: invoice.id,
      summary: `Generated invoice ${invoice.invoice_number} for ${patient.name} (PKR ${invoice.total_amount})`,
      newValues: invoice,
      ipAddress: getClientIp(req)
    });

    req.flash(
      'success',
      `Treatment added and invoice ${invoice.invoice_number} generated.`,
      waFlashAction(waInvoice, 'Send Invoice on WhatsApp (Free) →')
    );
    return res.redirect(`/patients/${patientId}`);
  })
);

router.get(
  '/treatments/:id/edit',
  requireRoles('Admin', 'Doctor', 'Receptionist'),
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
  requireRoles('Admin', 'Doctor', 'Receptionist'),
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

    const updated = await repo.updateTreatment(id, {
      treatment_name,
      agreed_fee,
      discount,
      start_date: req.body.start_date || todayISO(),
      due_date: req.body.due_date || null,
      status: req.body.status || 'Ongoing',
      notes: (req.body.notes || '').trim()
    });

    await repo.logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'treatment',
      entityId: id,
      summary: `Updated treatment "${updated.treatment_name}" for ${existing.patient_name}`,
      oldValues: existing,
      newValues: updated,
      ipAddress: getClientIp(req)
    });

    req.flash('success', 'Treatment plan and linked invoice updated.');
    return res.redirect(`/patients/${existing.patient_id}`);
  })
);

router.post(
  '/treatments/:id/delete',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const existing = id ? await repo.getTreatmentById(id) : null;
    if (!existing) return res.status(404).render('error', { title: 'Not Found', message: 'Treatment not found.' });

    const deleted = await repo.deleteTreatment(id);
    if (deleted) {
      await repo.logAudit({
        user: req.user,
        action: 'DELETE',
        entityType: 'treatment',
        entityId: id,
        summary: `Deleted treatment "${existing.treatment_name}" for ${existing.patient_name}`,
        oldValues: deleted,
        ipAddress: getClientIp(req)
      });
    }

    req.flash('success', 'Treatment plan removed.');
    return res.redirect(`/patients/${existing.patient_id}`);
  })
);

// Invoices (Admin & Receptionist)
router.get(
  '/invoices',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const status = (req.query.status || '').trim();
    const q = (req.query.q || '').trim();
    const invoices = await repo.listInvoices({ status, q });
    res.render('invoices', { activeNav: 'invoices', invoices, filters: { status, q } });
  })
);

router.get(
  '/invoices/:id',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const invoice = id ? await repo.getInvoiceById(id) : null;
    if (!invoice) return res.status(404).render('error', { title: 'Not Found', message: 'Invoice not found.' });
    res.render('invoice_detail', { activeNav: 'invoices', invoice });
  })
);

router.get(
  '/invoices/:id/pdf',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const invoice = id ? await repo.getInvoiceById(id) : null;
    if (!invoice) return res.status(404).render('error', { title: 'Not Found', message: 'Invoice not found.' });
    const pdfBuffer = await generateInvoicePdfBuffer(invoice);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${invoice.invoice_number}.pdf"`);
    res.send(pdfBuffer);
  })
);

// Payments & Receipts (Admin & Receptionist; Delete is Admin only)
router.get(
  '/payments',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const q = (req.query.q || '').trim();
    const method = (req.query.method || '').trim();
    const payments = await repo.listPayments({ q, method });
    res.render('payments', { activeNav: 'payments', payments, filters: { q, method } });
  })
);

router.get(
  '/payments/add/:treatmentId',
  requireRoles('Admin', 'Receptionist'),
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
  requireRoles('Admin', 'Receptionist'),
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

    const refreshedTreatment = await repo.getTreatmentById(treatmentId);
    const remainingBalance = refreshedTreatment ? Math.max(0, Number(refreshedTreatment.balance || 0)) : 0;
    let waReceipt = null;
    if (treatment.patient_phone) {
      waReceipt = await sendPaymentReceiptWhatsApp({
        payment,
        patient: {
          id: treatment.patient_id,
          name: treatment.patient_name,
          phone: treatment.patient_phone
        },
        remainingBalance,
        sentBy: req.user.id
      });
    }

    await repo.logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'payment',
      entityId: payment.id,
      summary: `Recorded payment ${payment.receipt_number} of PKR ${payment.amount} (${payment.method}) for ${treatment.patient_name}`,
      newValues: payment,
      ipAddress: getClientIp(req)
    });

    req.flash(
      'success',
      `Payment recorded (${payment.receipt_number}).`,
      waFlashAction(waReceipt, 'Send Receipt on WhatsApp (Free) →')
    );
    return res.redirect(`/payments/${payment.id}/receipt`);
  })
);

router.get(
  '/payments/:id/receipt',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const payment = id ? await repo.getPaymentById(id) : null;
    if (!payment) return res.status(404).render('error', { title: 'Not Found', message: 'Receipt not found.' });
    res.render('receipt', { activeNav: 'payments', payment });
  })
);

router.post(
  '/payments/:id/delete',
  requireRoles('Admin'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const payment = id ? await repo.getPaymentById(id) : null;
    if (!payment) return res.status(404).render('error', { title: 'Not Found', message: 'Payment not found.' });

    const deleted = await repo.deletePayment(id);
    if (deleted) {
      await repo.logAudit({
        user: req.user,
        action: 'DELETE',
        entityType: 'payment',
        entityId: id,
        summary: `Deleted payment receipt ${payment.receipt_number} (PKR ${payment.amount}) for ${payment.patient_name}`,
        oldValues: deleted,
        ipAddress: getClientIp(req)
      });
    }

    req.flash('success', `Receipt ${payment.receipt_number} deleted and invoice balance updated.`);
    return res.redirect(`/patients/${payment.patient_id}`);
  })
);

// WhatsApp Queue & Logs (Admin + Receptionist)
router.get(
  '/whatsapp-logs',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const status = (req.query.status || '').trim();
    const templateName = (req.query.template_name || '').trim();
    const q = (req.query.q || '').trim();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = 30;
    const offset = (page - 1) * limit;

    const result = await repo.listWhatsAppLogs({ status, templateName, q, limit, offset });
    const rowsWithLinks = result.rows.map((row) => ({
      ...row,
      waUrl: buildWhatsAppWebUrl(row.phone, row.message_body),
      waBrowserUrl: buildWhatsAppBrowserUrl(row.phone, row.message_body)
    }));
    const totalPages = Math.max(1, Math.ceil(result.total / limit));

    res.render('admin_whatsapp_logs', {
      activeNav: 'whatsapp_logs',
      basePath: '/whatsapp-logs',
      logs: rowsWithLinks,
      total: result.total,
      page,
      totalPages,
      filters: { status, templateName, q }
    });
  })
);

router.post(
  '/whatsapp-logs/:id/retry',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) {
      req.flash('error', 'Invalid WhatsApp log ID.');
      return res.redirect('/whatsapp-logs');
    }

    const result = await retryWhatsAppLog(id, req.user.id);
    if (req.body.open_wa === '1') {
      const targetUrl = req.body.wa_target === 'web' ? result.waBrowserUrl : result.waUrl;
      if (targetUrl) {
        return res.redirect(targetUrl);
      }
    }

    if (result.mode === 'web_free' && result.waUrl) {
      req.flash('success', `WhatsApp message #${id} is ready.`, {
        url: result.waUrl,
        label: 'Open WhatsApp Web (Free) →',
        external: true
      });
    } else if (result.ok) {
      req.flash('success', `WhatsApp message #${id} retried and delivered.`);
    } else {
      req.flash('error', `Retry status (${result.status || 'failed'}): ${result.error || 'Could not send message.'}`);
    }
    return res.redirect('/whatsapp-logs');
  })
);

router.post(
  '/whatsapp-logs/run-reminders',
  requireRoles('Admin', 'Receptionist'),
  asyncHandler(async (req, res) => {
    const summary = await runDailyReminders();
    req.flash(
      'success',
      `Reminder check finished: ${summary.appointmentRemindersAttempted} appointment reminder(s) and ${summary.installmentRemindersAttempted} installment reminder(s) processed.`
    );
    return res.redirect('/whatsapp-logs');
  })
);

module.exports = router;
