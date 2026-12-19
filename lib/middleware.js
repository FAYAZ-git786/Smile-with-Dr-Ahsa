const { generateCsrfToken, safeTokenEqual } = require('./security');
const { getUserById } = require('../db/repository');

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 10;
const loginAttempts = new Map();

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    return { allowed: true, retryAfterMinutes: 0 };
  }
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    const retryAfterMinutes = Math.max(1, Math.ceil((entry.resetAt - now) / 60000));
    return { allowed: false, retryAfterMinutes };
  }
  return { allowed: true, retryAfterMinutes: 0 };
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearLoginAttempts(ip) {
  loginAttempts.delete(ip);
}

async function attachCurrentUser(req, res, next) {
  try {
    res.locals.currentUser = null;
    req.user = null;

    const userId = req.session?.userId;
    if (userId) {
      const user = await getUserById(userId);
      if (user && user.is_active) {
        req.user = user;
        res.locals.currentUser = user;
      } else {
        delete req.session.userId;
      }
    }
    next();
  } catch (err) {
    next(err);
  }
}

function csrfProtection(req, res, next) {
  if (!req.session) {
    return next(new Error('Session store is unavailable.'));
  }

  if (!req.session.csrfToken) {
    req.session.csrfToken = generateCsrfToken();
  }
  res.locals.csrfToken = req.session.csrfToken;

  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next();
  }

  // Cron trigger endpoint authenticates via CRON_SECRET rather than browser session cookies
  if ((req.originalUrl || '').startsWith('/api/v1/cron/')) {
    return next();
  }

  const submittedToken = req.body?._csrf || req.get('x-csrf-token') || '';
  if (!safeTokenEqual(submittedToken, req.session.csrfToken)) {
    if ((req.originalUrl || '').startsWith('/api/')) {
      return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
    }
    return res.status(403).render('error', {
      title: 'Security Check Failed',
      message: 'Your form session expired or the security token was invalid. Please go back, refresh the page, and try again.'
    });
  }

  return next();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    if ((req.originalUrl || '').startsWith('/api/')) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const nextUrl = encodeURIComponent(req.originalUrl || '/');
    return res.redirect(`/login?next=${nextUrl}`);
  }

  if (
    req.user.must_change_password &&
    !req.path.startsWith('/account/password') &&
    req.path !== '/logout' &&
    !(req.originalUrl || '').startsWith('/api/')
  ) {
    req.flash('error', 'Please change your temporary password before continuing.');
    return res.redirect('/account/password');
  }

  return next();
}

function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      if ((req.originalUrl || '').startsWith('/api/')) {
        return res.status(401).json({ error: 'Authentication required.' });
      }
      return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl || '/')}`);
    }

    if (!allowedRoles.includes(req.user.role)) {
      if ((req.originalUrl || '').startsWith('/api/')) {
        return res.status(403).json({ error: 'You do not have permission to access this resource.' });
      }
      return res.status(403).render('error', {
        title: 'Access Denied',
        message: 'Your role does not have permission to view or modify this page.'
      });
    }

    return next();
  };
}

module.exports = {
  getClientIp,
  checkLoginRateLimit,
  recordFailedLogin,
  clearLoginAttempts,
  attachCurrentUser,
  csrfProtection,
  requireAuth,
  requireRoles
};
