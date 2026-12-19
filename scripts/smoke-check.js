const fs = require('fs');
const path = require('path');
const http = require('http');
const ejs = require('ejs');

const { createApp } = require('../server');
const { formatMoney, formatDateInput, formatTimeShort } = require('../lib/formatters');

async function verifyTemplates() {
  const viewsDir = path.join(__dirname, '..', 'views');
  const files = fs.readdirSync(viewsDir).filter((f) => f.endsWith('.ejs'));

  const mockLocals = {
    clinic: { name: 'Smile With Dr. Asha Dental & Skin Clinic', subtitle: 'Clifton, Karachi', phone: '+92-300-0000000' },
    money: formatMoney,
    fmtDate: formatDateInput,
    fmtTime: formatTimeShort,
    activeNav: 'dashboard',
    flashMessages: [],
    stats: { patients: 0, today_appointments: 0, active_treatments: 0, treatments: 0, received: 0, balance: 0, open_invoices: 0 },
    todayAppointments: [],
    recent: [],
    patients: [],
    q: '',
    suggestedCode: 'P-001',
    patient: { id: 1, patient_code: 'P-001', name: 'Test', phone: '', email: '', gender: '', date_of_birth: null, address: '', medical_alerts: '', notes: '' },
    treatments: [],
    appointments: [],
    invoices: [],
    filters: { q: '', date: '', status: '', method: '' },
    services: [],
    service: null,
    catalog: [],
    selectedPatientId: '',
    today: '2026-12-18',
    treatment: { id: 1, patient_id: 1, patient_name: 'Test', patient_code: 'P-001', treatment_name: 'Braces', agreed_fee: 1000, discount: 0, net_fee: 1000, paid: 0, balance: 1000, start_date: '2026-12-18', status: 'Ongoing', notes: '' },
    history: [],
    invoice: { id: 1, invoice_number: 'INV-2026-0001', issue_date: '2026-12-18', status: 'Unpaid', patient_name: 'Test', patient_code: 'P-001', patient_phone: '', patient_email: '', patient_address: '', treatment_id: 1, treatment_name: 'Braces', subtotal: 1000, discount: 0, total_amount: 1000, paid_amount: 0, balance_due: 1000, payments: [] },
    payments: [],
    payment: { id: 1, receipt_number: 'RCP-2026-0001', payment_date: '2026-12-18', method: 'Cash', patient_id: 1, patient_name: 'Test', patient_code: 'P-001', treatment_name: 'Braces', invoice_number: 'INV-2026-0001', amount: 500, reference_no: '', note: '' },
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
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cssRes = await fetch(`${baseUrl}/static/style.css`);
    if (cssRes.status !== 200) {
      throw new Error(`Expected 200 for /static/style.css, got ${cssRes.status}`);
    }

    const notFoundRes = await fetch(`${baseUrl}/non-existent-route`);
    if (notFoundRes.status !== 404) {
      throw new Error(`Expected 404 for unknown route, got ${notFoundRes.status}`);
    }

    const apiNotFoundRes = await fetch(`${baseUrl}/api/v1/unknown`);
    if (apiNotFoundRes.status !== 404) {
      throw new Error(`Expected 404 for unknown API route, got ${apiNotFoundRes.status}`);
    }

    console.log('Verified Express app startup, static asset delivery, and 404 routing.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function main() {
  await verifyTemplates();
  await verifyServerRoutes();
  console.log('All local smoke checks passed.');
  process.exit(0);
}

main().catch((err) => {
  console.error('Smoke check failed:', err);
  process.exit(1);
});
