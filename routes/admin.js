const express = require('express');
const repo = require('../db/repository');
const { asyncHandler } = require('../lib/formatters');
const { hashPassword } = require('../lib/security');
const { normalizePakistaniPhone } = require('../lib/phone');
const { retryWhatsAppLog, buildWhatsAppWebUrl, buildWhatsAppBrowserUrl } = require('../lib/whatsapp');
const { runDailyReminders } = require('../lib/scheduler');
const { requireRoles, getClientIp } = require('../lib/middleware');

const router = express.Router();

const STAFF_ROLES = ['Admin', 'Doctor', 'Receptionist'];
const ALL_ROLES = ['Admin', 'Doctor', 'Receptionist', 'Patient'];

function parseId(raw) {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

router.use(requireRoles('Admin'));

// User Management
router.get(
  '/users',
  asyncHandler(async (req, res) => {
    const role = (req.query.role || '').trim();
    const status = (req.query.status || '').trim();
    const q = (req.query.q || '').trim();

    const users = await repo.listUsers({ role, status, q });
    res.render('admin_users', {
      activeNav: 'admin_users',
      users,
      filters: { role, status, q },
      allRoles: ALL_ROLES
    });
  })
);

router.get('/users/add', (req, res) => {
  res.render('admin_user_form', {
    activeNav: 'admin_users',
    userRecord: null,
    allowedRoles: STAFF_ROLES
  });
});

router.post(
  '/users/add',
  asyncHandler(async (req, res) => {
    const username = (req.body.username || '').trim().toLowerCase();
    const full_name = (req.body.full_name || '').trim();
    const email = (req.body.email || '').trim().toLowerCase();
    const role = (req.body.role || '').trim();
    const password = String(req.body.password || '');
    const mustChange = req.body.must_change_password === 'on';

    if (!username || !full_name || !STAFF_ROLES.includes(role) || password.length < 8) {
      req.flash('error', 'Username, full name, valid staff role, and password (min 8 chars) are required.');
      return res.redirect('/admin/users/add');
    }

    let phone = null;
    try {
      phone = normalizePakistaniPhone(req.body.phone);
    } catch (err) {
      req.flash('error', err.message);
      return res.redirect('/admin/users/add');
    }

    try {
      const password_hash = await hashPassword(password);
      const created = await repo.createUser({
        username,
        full_name,
        email: email || null,
        phone,
        password_hash,
        role,
        is_active: req.body.is_active !== 'off',
        must_change_password: mustChange
      });

      await repo.logAudit({
        user: req.user,
        action: 'CREATE',
        entityType: 'user',
        entityId: created.id,
        summary: `Created ${created.role} account "${created.username}" (${created.full_name})`,
        newValues: created,
        ipAddress: getClientIp(req)
      });

      req.flash('success', `User "${created.username}" (${created.role}) created successfully.`);
      return res.redirect('/admin/users');
    } catch (err) {
      if (err.code === '23505') {
        req.flash('error', 'Username, email, or mobile number is already assigned to another user.');
        return res.redirect('/admin/users/add');
      }
      throw err;
    }
  })
);

router.get(
  '/users/:id/edit',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const userRecord = id ? await repo.getUserById(id) : null;
    if (!userRecord) {
      return res.status(404).render('error', { title: 'Not Found', message: 'User account not found.' });
    }
    res.render('admin_user_form', {
      activeNav: 'admin_users',
      userRecord,
      allowedRoles: ALL_ROLES
    });
  })
);

router.post(
  '/users/:id/edit',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const existing = id ? await repo.getUserById(id) : null;
    if (!existing) {
      return res.status(404).render('error', { title: 'Not Found', message: 'User account not found.' });
    }

    const full_name = (req.body.full_name || '').trim();
    const email = (req.body.email || '').trim().toLowerCase();
    const role = (req.body.role || existing.role).trim();
    const is_active = req.body.is_active === 'on';
    const must_change_password = req.body.must_change_password === 'on';

    if (!full_name || !ALL_ROLES.includes(role)) {
      req.flash('error', 'Full name and valid role are required.');
      return res.redirect(`/admin/users/${id}/edit`);
    }

    if (id === req.user.id && (!is_active || role !== 'Admin')) {
      req.flash('error', 'You cannot disable your own Admin account or remove your own Admin role.');
      return res.redirect(`/admin/users/${id}/edit`);
    }

    let phone = null;
    try {
      phone = normalizePakistaniPhone(req.body.phone);
    } catch (err) {
      req.flash('error', err.message);
      return res.redirect(`/admin/users/${id}/edit`);
    }

    try {
      const updated = await repo.updateUser(id, {
        full_name,
        email: email || null,
        phone,
        role,
        is_active,
        must_change_password
      });

      await repo.logAudit({
        user: req.user,
        action: 'UPDATE',
        entityType: 'user',
        entityId: id,
        summary: `Updated account "${existing.username}"`,
        oldValues: existing,
        newValues: updated,
        ipAddress: getClientIp(req)
      });

      req.flash('success', `User "${existing.username}" updated.`);
      return res.redirect('/admin/users');
    } catch (err) {
      if (err.code === '23505') {
        req.flash('error', 'Email or mobile number already belongs to another user.');
        return res.redirect(`/admin/users/${id}/edit`);
      }
      throw err;
    }
  })
);

router.post(
  '/users/:id/toggle',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const existing = id ? await repo.getUserById(id) : null;
    if (!existing) {
      return res.status(404).render('error', { title: 'Not Found', message: 'User account not found.' });
    }
    if (id === req.user.id) {
      req.flash('error', 'You cannot disable your own Admin account.');
      return res.redirect('/admin/users');
    }

    const nextActive = !existing.is_active;
    const updated = await repo.toggleUserActive(id, nextActive);
    await repo.logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'user',
      entityId: id,
      summary: `${nextActive ? 'Enabled' : 'Disabled'} account "${existing.username}"`,
      oldValues: { is_active: existing.is_active },
      newValues: { is_active: updated.is_active },
      ipAddress: getClientIp(req)
    });

    req.flash('success', `Account "${existing.username}" ${nextActive ? 'enabled' : 'disabled'}.`);
    return res.redirect('/admin/users');
  })
);

router.post(
  '/users/:id/reset-password',
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const existing = id ? await repo.getUserById(id) : null;
    if (!existing) {
      return res.status(404).render('error', { title: 'Not Found', message: 'User account not found.' });
    }

    const newPassword = String(req.body.new_password || '');
    const forceChange = req.body.must_change_password === 'on';
    if (newPassword.length < 8) {
      req.flash('error', 'Reset password must be at least 8 characters long.');
      return res.redirect(`/admin/users/${id}/edit`);
    }

    const passwordHash = await hashPassword(newPassword);
    await repo.setUserPassword(id, passwordHash, forceChange);
    await repo.logAudit({
      user: req.user,
      action: 'PASSWORD_RESET',
      entityType: 'user',
      entityId: id,
      summary: `Admin reset password for "${existing.username}"`,
      newValues: { must_change_password: forceChange },
      ipAddress: getClientIp(req)
    });

    req.flash('success', `Password reset for "${existing.username}".`);
    return res.redirect('/admin/users');
  })
);

// Audit Log Viewer
router.get(
  '/audit-logs',
  asyncHandler(async (req, res) => {
    const action = (req.query.action || '').trim();
    const entityType = (req.query.entity_type || '').trim();
    const userId = (req.query.user_id || '').trim();
    const dateFrom = (req.query.date_from || '').trim();
    const dateTo = (req.query.date_to || '').trim();
    const q = (req.query.q || '').trim();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = 30;
    const offset = (page - 1) * limit;

    const [result, users] = await Promise.all([
      repo.listAuditLogs({ action, entityType, userId, dateFrom, dateTo, q, limit, offset }),
      repo.listUsers({})
    ]);

    const totalPages = Math.max(1, Math.ceil(result.total / limit));
    res.render('admin_audit_logs', {
      activeNav: 'audit_logs',
      logs: result.rows,
      total: result.total,
      page,
      totalPages,
      users,
      filters: { action, entityType, userId, dateFrom, dateTo, q }
    });
  })
);

// WhatsApp Logs & Retries (Admin only)
router.get(
  '/whatsapp-logs',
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
      basePath: '/admin/whatsapp-logs',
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
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) {
      req.flash('error', 'Invalid WhatsApp log ID.');
      return res.redirect('/admin/whatsapp-logs');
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
    return res.redirect('/admin/whatsapp-logs');
  })
);

router.post(
  '/whatsapp-logs/run-reminders',
  asyncHandler(async (req, res) => {
    const summary = await runDailyReminders();
    req.flash(
      'success',
      `Reminder check finished: ${summary.appointmentRemindersAttempted} appointment reminder(s) and ${summary.installmentRemindersAttempted} installment reminder(s) processed.`
    );
    return res.redirect('/admin/whatsapp-logs');
  })
);

module.exports = router;
