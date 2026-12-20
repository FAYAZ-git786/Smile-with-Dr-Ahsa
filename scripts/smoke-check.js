const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const ejs = require('ejs');

const { createApp } = require('../server');
const { formatMoney, formatDateInput, formatDateTimePKT, formatTimeShort } = require('../lib/formatters');
const { formatPakistaniPhone, normalizePakistaniPhone } = require('../lib/phone');
const { normalizeCNIC } = require('../lib/cnic');
const { hashPassword, verifyPassword, generateOtpCode, hashOtp, generateTempPassword } = require('../lib/security');
const { signInvoiceToken, verifyInvoiceToken, generateInvoicePdfBuffer } = require('../lib/pdf');
const { addDaysToISODate } = require('../lib/scheduler');
const {
  getWhatsAppMode,
  normalizeWhatsAppDigits,
  buildWhatsAppWebUrl,
  buildWhatsAppBrowserUrl,
  buildTurnAlertText,
  buildAppointmentConfirmationText,
  buildInvoiceBillText,
  buildPaymentReceiptText
} = require('../lib/whatsapp');

async function verifyUnitHelpers() {
  assert.strictEqual(normalizePakistaniPhone('0300-1234567'), '923001234567');
  assert.strictEqual(normalizePakistaniPhone('+92 321 9876543'), '923219876543');
  assert.strictEqual(normalizePakistaniPhone('923331112233'), '923331112233');
  assert.strictEqual(normalizePakistaniPhone(''), null);
  assert.throws(() => normalizePakistaniPhone('12345'), /Invalid Pakistani mobile number/);

  assert.strictEqual(normalizeCNIC('4230112345671'), '42301-1234567-1');
  assert.strictEqual(normalizeCNIC('42301-1234567-1'), '42301-1234567-1');
  assert.strictEqual(normalizeCNIC(''), null);
  assert.throws(() => normalizeCNIC('12345'), /Invalid CNIC format/);

  const otp = generateOtpCode();
  assert(/^\d{6}$/.test(otp), 'OTP must be 6 digits');
  assert.strictEqual(hashOtp(otp).length, 64);
  assert(generateTempPassword(10).length === 10);

  const hash = await hashPassword('ClinicPass#2026');
  assert.strictEqual(await verifyPassword('ClinicPass#2026', hash), true);
  assert.strictEqual(await verifyPassword('WrongPass', hash), false);

  const tok = signInvoiceToken(42, 'INV-2026-0042');
  assert.strictEqual(verifyInvoiceToken(42, 'INV-2026-0042', tok), true);
  assert.strictEqual(verifyInvoiceToken(42, 'INV-2026-0042', 'invalid'), false);
  assert.strictEqual(addDaysToISODate('2026-12-31', 1), '2027-01-01');
  assert.strictEqual(addDaysToISODate('2026-12-30', 2), '2027-01-01');

  const pdfBuf = await generateInvoicePdfBuffer({
    id: 1,
    invoice_number: 'INV-2026-0001',
    status: 'Partial',
    issue_date: '2026-12-18',
    due_date: '2026-12-25',
    patient_name: 'Test Patient',
    patient_code: 'P-001',
    patient_phone: '923001234567',
    treatment_name: 'Braces',
    subtotal: 150000,
    discount: 0,
    total_amount: 150000,
    paid_amount: 30000,
    balance_due: 120000,
    payments: [{ receipt_number: 'RCP-2026-0001', payment_date: '2026-12-18', method: 'Cash', amount: 30000 }]
  });
  assert(Buffer.isBuffer(pdfBuf) && pdfBuf.slice(0, 4).toString() === '%PDF', 'Generated buffer must be a valid PDF');

  assert.strictEqual(normalizeWhatsAppDigits('0337-2428388'), '923372428388');
  assert.strictEqual(normalizeWhatsAppDigits('00923372428388'), '923372428388');
  assert.strictEqual(normalizeWhatsAppDigits('+92-337-2428388'), '923372428388');

  const waUrl = buildWhatsAppWebUrl('923001234567', 'Hello SmileCare');
  assert.strictEqual(waUrl, 'https://wa.me/923001234567?text=Hello%20SmileCare');
  const waBrowserUrl = buildWhatsAppBrowserUrl('0337-2428388', 'Hello SmileCare');
  assert.strictEqual(waBrowserUrl, 'https://web.whatsapp.com/send?phone=923372428388&text=Hello%20SmileCare');
  const turnText = buildTurnAlertText({ appointment: { token_number: 3 }, patient: { name: 'Ayesha' } });
  assert(turnText.includes('Token No: 3') && turnText.includes('Ayesha'), 'Turn alert text must include patient and token');
  console.log('Verified password hashing, OTP, CNIC, phone normalization, PDF generation, WhatsApp Web links, and scheduler dates.');
}

async function verifyTemplates() {
  const viewsDir = path.join(__dirname, '..', 'views');
  const files = fs.readdirSync(viewsDir).filter((f) => f.endsWith('.ejs'));

  const mockLocals = {
    clinic: {
      name: 'Smile With Dr. Asha Dental & Skin Clinic',
      subtitle: 'Clifton, Karachi',
      phone: '+92-337-2428388',
      whatsappDigits: '923372428388',
      telHref: 'tel:+923372428388',
      whatsappUrl: 'https://wa.me/923372428388?text=Hello',
      whatsappBrowserUrl: 'https://web.whatsapp.com/send?phone=923372428388&text=Hello'
    },
    currentUser: { id: 1, username: 'admin', full_name: 'Clinic Admin', role: 'Admin', must_change_password: false, patient_id: 1 },
    csrfToken: 'test-csrf-token',
    whatsappMode: getWhatsAppMode(),
    waHelpers: {
      buildWhatsAppWebUrl,
      buildWhatsAppBrowserUrl,
      buildAppointmentConfirmationText,
      buildTurnAlertText,
      buildInvoiceBillText,
      buildPaymentReceiptText
    },
    nextUrl: '/',
    money: formatMoney,
    fmtDate: formatDateInput,
    fmtDateTime: formatDateTimePKT,
    fmtTime: formatTimeShort,
    fmtPhone: formatPakistaniPhone,
    activeNav: 'dashboard',
    flashMessages: [],
    stats: { patients: 0, today_appointments: 0, active_treatments: 0, treatments: 0, received: 0, balance: 0, open_invoices: 0 },
    todayAppointments: [],
    recent: [],
    patients: [],
    q: '',
    suggestedCode: 'P-001',
    patient: { id: 1, patient_code: 'P-001', name: 'Test', phone: '923001234567', cnic: '42301-1234567-1', email: '', gender: '', date_of_birth: null, address: '', medical_alerts: '', notes: '' },
    portalAccount: null,
    pendingUser: { id: 2, full_name: 'Pending Patient', phone: '923001234567' },
    otpInfo: { resend_count: 0, is_expired: false },
    remainingResends: 3,
    whatsappConfigured: false,
    treatments: [],
    appointments: [],
    doctors: [],
    invoices: [],
    filters: { q: '', date: '', status: '', method: '', role: '', action: '', entityType: '', userId: '', dateFrom: '', dateTo: '', templateName: '' },
    services: [],
    service: null,
    catalog: [],
    selectedPatientId: '',
    today: '2026-12-18',
    treatment: { id: 1, patient_id: 1, patient_name: 'Test', patient_code: 'P-001', treatment_name: 'Braces', agreed_fee: 1000, discount: 0, net_fee: 1000, paid: 0, balance: 1000, start_date: '2026-12-18', status: 'Ongoing', notes: '' },
    history: [],
    invoice: { id: 1, invoice_number: 'INV-2026-0001', issue_date: '2026-12-18', status: 'Unpaid', patient_name: 'Test', patient_code: 'P-001', patient_phone: '923001234567', patient_email: '', patient_address: '', treatment_id: 1, treatment_name: 'Braces', subtotal: 1000, discount: 0, total_amount: 1000, paid_amount: 0, balance_due: 1000, payments: [] },
    payments: [],
    payment: { id: 1, receipt_number: 'RCP-2026-0001', payment_date: '2026-12-18', method: 'Cash', patient_id: 1, patient_name: 'Test', patient_code: 'P-001', treatment_name: 'Braces', invoice_number: 'INV-2026-0001', amount: 500, reference_no: '', note: '' },
    users: [],
    allRoles: ['Admin', 'Doctor', 'Receptionist', 'Patient'],
    allowedRoles: ['Admin', 'Doctor', 'Receptionist'],
    userRecord: null,
    logs: [],
    total: 0,
    page: 1,
    totalPages: 1,
    pageTitle: 'Test · SmileCare',
    heading: 'Test Heading',
    title: 'Error',
    message: 'Test error'
  };

  for (const file of files) {
    const filePath = path.join(viewsDir, file);
    const src = fs.readFileSync(filePath, 'utf8');
    ejs.render(src, mockLocals, { filename: filePath });
  }
  console.log(`Verified ${files.length} EJS templates render cleanly.`);
}

async function verifyServerRoutes() {
  const app = createApp({ useMemorySession: true });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cssRes = await fetch(`${baseUrl}/static/style.css`);
    assert.strictEqual(cssRes.status, 200, 'Expected 200 for /static/style.css');

    const loginRes = await fetch(`${baseUrl}/login`);
    assert.strictEqual(loginRes.status, 200, 'Expected 200 for /login');
    const loginHtml = await loginRes.text();
    assert(loginHtml.includes('name="_csrf"'), 'Login form must include CSRF token');

    const registerRes = await fetch(`${baseUrl}/register`);
    assert.strictEqual(registerRes.status, 200, 'Expected 200 for /register');
    const regHtml = await registerRes.text();
    assert(regHtml.includes('Register &amp; Send WhatsApp OTP'), 'Register page must render patient registration form');

    const verifyOtpRes = await fetch(`${baseUrl}/verify-otp`, { redirect: 'manual' });
    assert.strictEqual(verifyOtpRes.status, 302, 'Expected 302 on /verify-otp without pending session');

    const csrfFailRes = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'identifier=admin&password=wrong'
    });
    assert.strictEqual(csrfFailRes.status, 403, 'Expected 403 when POST lacks CSRF token');

    for (const protectedPath of ['/patients', '/appointments', '/invoices', '/payments', '/whatsapp-logs', '/admin/users', '/admin/audit-logs', '/portal', '/portal/book', '/portal/profile']) {
      const res = await fetch(`${baseUrl}${protectedPath}`, { redirect: 'manual' });
      assert.strictEqual(res.status, 302, `Expected 302 redirect on unauthenticated ${protectedPath}`);
      assert((res.headers.get('location') || '').startsWith('/login'), `Expected redirect to /login for ${protectedPath}`);
    }

    const apiPatientsRes = await fetch(`${baseUrl}/api/v1/patients`);
    assert.strictEqual(apiPatientsRes.status, 401, 'Expected 401 on unauthenticated /api/v1/patients');

    const apiUnknownRes = await fetch(`${baseUrl}/api/v1/unknown`);
    assert.strictEqual(apiUnknownRes.status, 401, 'Expected 401 on unauthenticated /api/v1/unknown');

    const cronUnauthRes = await fetch(`${baseUrl}/api/v1/cron/reminders`, { method: 'POST' });
    assert.strictEqual(cronUnauthRes.status, 401, 'Expected 401 on unauthorized /api/v1/cron/reminders');

    console.log('Verified auth gates, CSRF protection, cron auth, and public routes.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function main() {
  await verifyUnitHelpers();
  await verifyTemplates();
  await verifyServerRoutes();
  console.log('All smoke checks passed.');
  process.exit(0);
}

main().catch((err) => {
  console.error('Smoke check failed:', err);
  process.exit(1);
});
