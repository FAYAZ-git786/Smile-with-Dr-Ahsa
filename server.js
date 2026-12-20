require('dotenv').config();
process.env.TZ = process.env.TZ || 'Asia/Karachi';

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);

const { pool, applySchema } = require('./db/pool');
const { flashMiddleware } = require('./lib/flash');
const {
  formatMoney,
  formatDateInput,
  formatDateTimePKT,
  formatTimeShort,
  formatPhone
} = require('./lib/formatters');
const { attachCurrentUser, csrfProtection } = require('./lib/middleware');
const { startReminderScheduler } = require('./lib/scheduler');
const {
  getWhatsAppMode,
  isWhatsAppConfigured,
  normalizeWhatsAppDigits,
  buildWhatsAppWebUrl,
  buildWhatsAppBrowserUrl,
  buildAppointmentConfirmationText,
  buildTurnAlertText,
  buildInvoiceBillText,
  buildPaymentReceiptText
} = require('./lib/whatsapp');
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const portalRoutes = require('./routes/portal');
const webRoutes = require('./routes/web');
const apiRoutes = require('./routes/api');

function resolveSessionSecret() {
  const configured = (process.env.SESSION_SECRET || '').trim();
  if (configured) return configured;

  if (process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET environment variable must be set in production.');
  }
  return crypto.randomBytes(32).toString('hex');
}

function createApp({ useMemorySession = false } = {}) {
  const app = express();
  const isProd = process.env.NODE_ENV === 'production';

  app.set('trust proxy', 1);
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));

  app.use(
    helmet({
      contentSecurityPolicy: false
    })
  );
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use('/static', express.static(path.join(__dirname, 'static')));

  const sessionOptions = {
    name: 'smilecare.sid',
    secret: resolveSessionSecret(),
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      maxAge: 12 * 60 * 60 * 1000
    }
  };

  if (!useMemorySession) {
    sessionOptions.store = new pgSession({
      pool,
      tableName: 'user_sessions',
      createTableIfMissing: true
    });
  }

  app.use(session(sessionOptions));

  // Template locals & clinic branding (available to all middlewares & error views)
  app.use((req, res, next) => {
    const rawClinicPhone = process.env.CLINIC_PHONE || '+92-337-2428388';
    const rawClinicWhatsapp = process.env.CLINIC_WHATSAPP || rawClinicPhone;
    const clinicDigits = normalizeWhatsAppDigits(rawClinicWhatsapp);
    const clinicTel = clinicDigits ? `+${clinicDigits}` : rawClinicPhone;
    const clinicInquiry = 'Assalam-o-Alaikum, I would like to inquire about Smile With Dr. Asha Dental & Skin Clinic.';

    res.locals.clinic = {
      name: process.env.CLINIC_NAME || 'Smile With Dr. Asha Dental & Skin Clinic',
      subtitle: process.env.CLINIC_SUBTITLE || 'Clifton Centre, Office #4, Block 5, Clifton, Karachi',
      phone: rawClinicPhone,
      whatsappDigits: clinicDigits,
      telHref: `tel:${clinicTel}`,
      whatsappUrl: buildWhatsAppWebUrl(clinicDigits, clinicInquiry),
      whatsappBrowserUrl: buildWhatsAppBrowserUrl(clinicDigits, clinicInquiry)
    };
    res.locals.money = formatMoney;
    res.locals.fmtDate = formatDateInput;
    res.locals.fmtDateTime = formatDateTimePKT;
    res.locals.fmtTime = formatTimeShort;
    res.locals.fmtPhone = formatPhone;
    res.locals.whatsappMode = getWhatsAppMode();
    res.locals.whatsappConfigured = isWhatsAppConfigured();
    res.locals.waHelpers = {
      buildWhatsAppWebUrl,
      buildWhatsAppBrowserUrl,
      buildAppointmentConfirmationText,
      buildTurnAlertText,
      buildInvoiceBillText,
      buildPaymentReceiptText
    };
    res.locals.activeNav = '';
    next();
  });

  app.use(flashMiddleware);
  app.use(attachCurrentUser);
  app.use(csrfProtection);

  app.use('/api/v1', apiRoutes);
  app.use('/', authRoutes);
  app.use('/admin', adminRoutes);
  app.use('/portal', portalRoutes);
  app.use('/', webRoutes);

  // 404 handler
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Endpoint not found' });
    }
    return res.status(404).render('error', {
      title: 'Page Not Found',
      message: 'The requested page does not exist.'
    });
  });

  // Error handler
  app.use((err, req, res, next) => {
    console.error(err);
    const isDbConnectionErr =
      err.code === 'ECONNREFUSED' ||
      err.code === '28P01' ||
      err.code === '3D000' ||
      err.code === 'ENOTFOUND';

    const userMessage = isDbConnectionErr
      ? 'Unable to connect to PostgreSQL. Verify DATABASE_URL / PG* settings in .env and ensure PostgreSQL is running.'
      : err.message || 'An unexpected server error occurred.';

    if (req.path.startsWith('/api/')) {
      return res.status(isDbConnectionErr ? 503 : 500).json({ error: userMessage });
    }
    return res.status(isDbConnectionErr ? 503 : 500).render('error', {
      title: isDbConnectionErr ? 'Database Connection Error' : 'Server Error',
      message: userMessage
    });
  });

  return app;
}

async function startServer() {
  const port = Number(process.env.PORT || 5000);
  try {
    await applySchema();
    console.log('PostgreSQL schema verified.');
  } catch (err) {
    console.warn('Warning: Could not verify PostgreSQL schema on startup:', err.message);
    console.warn('Configure .env with your PostgreSQL credentials and run `npm run db:migrate`.');
  }

  const app = createApp();
  return app.listen(port, () => {
    console.log(`SmileCare server running at http://127.0.0.1:${port}`);
    if (process.env.ENABLE_REMINDER_SCHEDULER !== 'false') {
      startReminderScheduler();
    }
  });
}

if (require.main === module) {
  startServer();
}

module.exports = { createApp, startServer };
