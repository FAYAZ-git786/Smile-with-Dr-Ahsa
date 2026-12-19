const express = require('express');
const repo = require('../db/repository');
const { asyncHandler, formatPhone } = require('../lib/formatters');
const { hashPassword, verifyPassword, generateCsrfToken } = require('../lib/security');
const { sendPatientOtpWhatsApp, isWhatsAppConfigured } = require('../lib/whatsapp');
const {
  getClientIp,
  checkLoginRateLimit,
  recordFailedLogin,
  clearLoginAttempts,
  requireAuth
} = require('../lib/middleware');

const router = express.Router();

function sanitizeNextUrl(rawNext) {
  if (!rawNext || typeof rawNext !== 'string') return '/';
  const trimmed = rawNext.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  return trimmed;
}

router.get('/login', (req, res) => {
  if (req.user) {
    return res.redirect(req.user.role === 'Patient' ? '/portal' : '/');
  }
  const nextUrl = sanitizeNextUrl(req.query.next);
  res.render('login', {
    pageTitle: 'Sign In · SmileCare',
    nextUrl
  });
});

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const ip = getClientIp(req);
    const rate = checkLoginRateLimit(ip);
    if (!rate.allowed) {
      req.flash('error', `Too many login attempts. Please wait ${rate.retryAfterMinutes} minute(s) and try again.`);
      return res.redirect('/login');
    }

    const identifier = (req.body.identifier || '').trim();
    const password = String(req.body.password || '');
    const nextUrl = sanitizeNextUrl(req.body.next);

    if (!identifier || !password) {
      req.flash('error', 'Please enter your username/email/mobile and password.');
      return res.redirect('/login');
    }

    const user = await repo.findUserForLogin(identifier);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      recordFailedLogin(ip);
      req.flash('error', 'Invalid credentials. Please check your login details and try again.');
      return res.redirect(`/login${nextUrl !== '/' ? `?next=${encodeURIComponent(nextUrl)}` : ''}`);
    }

    if (!user.is_active && user.role === 'Patient' && !user.phone_verified) {
      req.session.pendingOtpUserId = user.id;
      req.flash('error', 'Your mobile number is not verified yet. Enter your 6-digit OTP or click Resend OTP.');
      return res.redirect('/verify-otp');
    }

    if (!user.is_active) {
      req.flash('error', 'This account has been disabled. Contact the Clinic Administrator.');
      return res.redirect('/login');
    }

    clearLoginAttempts(ip);
    await repo.touchLastLogin(user.id);
    await repo.logAudit({
      user,
      action: 'LOGIN',
      entityType: 'auth',
      entityId: user.id,
      summary: `${user.full_name} (${user.role}) signed in`,
      ipAddress: ip
    });

    req.session.regenerate((err) => {
      if (err) {
        req.flash('error', 'Could not start session. Please try again.');
        return res.redirect('/login');
      }
      req.session.userId = user.id;
      req.session.csrfToken = generateCsrfToken();

      if (user.must_change_password) {
        req.session.flashMessages = [
          { category: 'error', message: 'Please set a new password before continuing.' }
        ];
        return req.session.save(() => res.redirect('/account/password'));
      }

      const destination =
        nextUrl !== '/'
          ? nextUrl
          : user.role === 'Patient'
            ? '/portal'
            : '/';

      return req.session.save(() => res.redirect(destination));
    });
  })
);

router.get('/register', (req, res) => {
  if (req.user) {
    return res.redirect(req.user.role === 'Patient' ? '/portal' : '/');
  }
  const nextUrl = sanitizeNextUrl(req.query.next);
  res.render('register', {
    pageTitle: 'Patient Registration · SmileCare',
    nextUrl
  });
});

router.post(
  '/register',
  asyncHandler(async (req, res) => {
    if (req.user) {
      return res.redirect(req.user.role === 'Patient' ? '/portal' : '/');
    }

    const full_name = (req.body.full_name || '').trim();
    const phone = (req.body.phone || '').trim();
    const cnic = (req.body.cnic || '').trim();
    const date_of_birth = req.body.date_of_birth || null;
    const gender = (req.body.gender || '').trim();
    const address = (req.body.address || '').trim();
    const email = (req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const confirm_password = String(req.body.confirm_password || '');
    const nextUrl = sanitizeNextUrl(req.body.next);

    if (!full_name || !phone || !password) {
      req.flash('error', 'Full name, WhatsApp mobile number, and password are required.');
      return res.redirect('/register');
    }
    if (password.length < 8) {
      req.flash('error', 'Password must be at least 8 characters long.');
      return res.redirect('/register');
    }
    if (password !== confirm_password) {
      req.flash('error', 'Password and confirm password do not match.');
      return res.redirect('/register');
    }

    try {
      const password_hash = await hashPassword(password);
      const result = await repo.registerPatientWithOtp({
        full_name,
        phone,
        cnic,
        date_of_birth,
        gender,
        address,
        email: email || null,
        password_hash
      });

      const waResult = await sendPatientOtpWhatsApp({
        patientId: result.patientId,
        phone: result.user.phone,
        otpCode: result.otpCode,
        patientName: result.user.full_name
      });

      req.session.pendingOtpUserId = result.user.id;
      if (nextUrl && nextUrl !== '/') {
        req.session.postVerifyNext = nextUrl;
      }

      if (waResult.mode === 'cloud_api' && waResult.ok) {
        req.flash('success', `A 6-digit verification code has been sent via WhatsApp to ${formatPhone(result.user.phone)}.`);
      } else if (process.env.WHATSAPP_OTP_PREVIEW === 'true') {
        req.flash('success', `Verification code for ${formatPhone(result.user.phone)}: ${result.otpCode}`);
      } else {
        req.flash('error', 'Account created. Contact clinic reception on WhatsApp to receive your 6-digit verification code.');
      }

      return req.session.save(() => res.redirect('/verify-otp'));
    } catch (err) {
      if (err.code === 'OTP_RESEND_LIMIT' && err.userId) {
        req.session.pendingOtpUserId = err.userId;
        req.flash('error', err.message);
        return req.session.save(() => res.redirect('/verify-otp'));
      }
      if (err.code === 'DUPLICATE_MOBILE' || err.code === '23505') {
        req.flash('error', err.message || 'An account with this mobile number or CNIC already exists.');
        return res.redirect('/register');
      }
      req.flash('error', err.message || 'Could not complete registration.');
      return res.redirect('/register');
    }
  })
);

router.get(
  '/verify-otp',
  asyncHandler(async (req, res) => {
    const pendingUserId = req.session?.pendingOtpUserId;
    if (!pendingUserId) {
      req.flash('error', 'Please register or sign in first.');
      return res.redirect('/register');
    }

    const status = await repo.getPendingOtpStatus(pendingUserId, 'register');
    if (!status) {
      delete req.session.pendingOtpUserId;
      req.flash('error', 'Registration session not found. Please register again.');
      return res.redirect('/register');
    }

    if (status.user.is_active && status.user.phone_verified) {
      delete req.session.pendingOtpUserId;
      req.flash('success', 'Your mobile number is already verified. Please sign in.');
      return res.redirect('/login');
    }

    const resendCount = status.otp ? Number(status.otp.resend_count || 0) : 0;
    const remainingResends = Math.max(0, 3 - resendCount);

    res.render('verify_otp', {
      pageTitle: 'Verify WhatsApp OTP · SmileCare',
      pendingUser: status.user,
      otpInfo: status.otp,
      remainingResends,
      whatsappConfigured: isWhatsAppConfigured()
    });
  })
);

router.post(
  '/verify-otp',
  asyncHandler(async (req, res) => {
    const pendingUserId = req.session?.pendingOtpUserId;
    if (!pendingUserId) {
      req.flash('error', 'Verification session expired. Please register or sign in again.');
      return res.redirect('/register');
    }

    const result = await repo.verifyPatientOtp(pendingUserId, req.body.otp_code);
    if (!result.ok) {
      req.flash('error', result.error);
      return res.redirect('/verify-otp');
    }

    const user = result.user;
    const nextAfterVerify = sanitizeNextUrl(req.session.postVerifyNext || '/portal');
    const ip = getClientIp(req);

    await repo.touchLastLogin(user.id);
    await repo.logAudit({
      user,
      action: 'CREATE',
      entityType: 'patient_account',
      entityId: user.id,
      summary: `Patient ${user.full_name} verified WhatsApp OTP and activated portal account`,
      newValues: { user_id: user.id, patient_id: user.patient_id, phone: user.phone },
      ipAddress: ip
    });

    req.session.regenerate((err) => {
      if (err) {
        req.flash('success', 'Mobile verified! Please sign in.');
        return res.redirect('/login');
      }
      req.session.userId = user.id;
      req.session.csrfToken = generateCsrfToken();
      req.session.flashMessages = [
        { category: 'success', message: 'Mobile number verified! Welcome to your SmileCare Patient Portal.' }
      ];
      const destination = nextAfterVerify !== '/' ? nextAfterVerify : '/portal';
      return req.session.save(() => res.redirect(destination));
    });
  })
);

router.post(
  '/verify-otp/resend',
  asyncHandler(async (req, res) => {
    const pendingUserId = req.session?.pendingOtpUserId;
    if (!pendingUserId) {
      req.flash('error', 'Verification session expired. Please register again.');
      return res.redirect('/register');
    }

    const result = await repo.resendPatientOtp(pendingUserId);
    if (!result.ok) {
      req.flash('error', result.error);
      return res.redirect('/verify-otp');
    }

    const waResult = await sendPatientOtpWhatsApp({
      patientId: result.user.patient_id,
      phone: result.user.phone,
      otpCode: result.otpCode,
      patientName: result.user.full_name
    });

    if (waResult.mode === 'cloud_api' && waResult.ok) {
      req.flash('success', `New 6-digit OTP sent to ${formatPhone(result.user.phone)}. (${result.remainingResends} resend(s) remaining)`);
    } else if (process.env.WHATSAPP_OTP_PREVIEW === 'true') {
      req.flash('success', `New OTP for ${formatPhone(result.user.phone)}: ${result.otpCode} (${result.remainingResends} resend(s) remaining)`);
    } else {
      req.flash('error', `OTP regenerated (${result.remainingResends} resend(s) remaining). Contact clinic reception on WhatsApp for your code.`);
    }

    return res.redirect('/verify-otp');
  })
);

router.post(
  '/logout',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = req.user;
    const ip = getClientIp(req);
    await repo.logAudit({
      user,
      action: 'LOGOUT',
      entityType: 'auth',
      entityId: user.id,
      summary: `${user.full_name} (${user.role}) signed out`,
      ipAddress: ip
    });

    req.session.destroy(() => {
      res.clearCookie('smilecare.sid');
      res.redirect('/login');
    });
  })
);

router.get('/account/password', requireAuth, (req, res) => {
  res.render('account_password', {
    activeNav: 'account',
    pageTitle: 'Change Password · SmileCare',
    heading: 'Account Security'
  });
});

router.post(
  '/account/password',
  requireAuth,
  asyncHandler(async (req, res) => {
    const currentPassword = String(req.body.current_password || '');
    const newPassword = String(req.body.new_password || '');
    const confirmPassword = String(req.body.confirm_password || '');

    if (!currentPassword || !newPassword || !confirmPassword) {
      req.flash('error', 'All password fields are required.');
      return res.redirect('/account/password');
    }
    if (newPassword.length < 8) {
      req.flash('error', 'New password must be at least 8 characters long.');
      return res.redirect('/account/password');
    }
    if (newPassword !== confirmPassword) {
      req.flash('error', 'New password and confirmation do not match.');
      return res.redirect('/account/password');
    }

    const userWithSecret = await repo.getUserWithSecretById(req.user.id);
    if (!userWithSecret || !(await verifyPassword(currentPassword, userWithSecret.password_hash))) {
      req.flash('error', 'Current password is incorrect.');
      return res.redirect('/account/password');
    }

    const nextHash = await hashPassword(newPassword);
    await repo.setUserPassword(req.user.id, nextHash, false);
    await repo.logAudit({
      user: req.user,
      action: 'PASSWORD_RESET',
      entityType: 'user',
      entityId: req.user.id,
      summary: `${req.user.full_name} updated their own password`,
      ipAddress: getClientIp(req)
    });

    req.flash('success', 'Your password has been updated.');
    return res.redirect(req.user.role === 'Patient' ? '/portal' : '/');
  })
);

module.exports = router;
