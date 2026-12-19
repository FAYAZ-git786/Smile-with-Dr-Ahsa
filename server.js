require('dotenv').config();
const path = require('path');
const express = require('express');
const helmet = require('helmet');

const { applySchema } = require('./db/pool');
const { flashMiddleware } = require('./lib/flash');
const { formatMoney, formatDateInput, formatTimeShort } = require('./lib/formatters');
const webRoutes = require('./routes/web');
const apiRoutes = require('./routes/api');

function createApp() {
  const app = express();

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
  app.use(flashMiddleware);

  // Template locals & clinic branding
  app.use((req, res, next) => {
    res.locals.clinic = {
      name: process.env.CLINIC_NAME || 'Smile With Dr. Asha Dental & Skin Clinic',
      subtitle: process.env.CLINIC_SUBTITLE || 'Clifton Centre, Block 5, Clifton, Karachi',
      phone: process.env.CLINIC_PHONE || '+92-300-0000000'
    };
    res.locals.money = formatMoney;
    res.locals.fmtDate = formatDateInput;
    res.locals.fmtTime = formatTimeShort;
    res.locals.activeNav = '';
    next();
  });

  app.use('/api/v1', apiRoutes);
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
  });
}

if (require.main === module) {
  startServer();
}

module.exports = { createApp, startServer };
