const { query, withTransaction } = require('./pool');

async function generateDocNumber(client, table, column, prefix) {
  const year = new Date().getFullYear();
  const likePattern = `${prefix}-${year}-%`;
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(CAST(SPLIT_PART(${column}, '-', 3) AS INTEGER)), 0) AS max_seq
     FROM ${table}
     WHERE ${column} LIKE $1`,
    [likePattern]
  );
  const nextSeq = Number(rows[0].max_seq || 0) + 1;
  return `${prefix}-${year}-${String(nextSeq).padStart(4, '0')}`;
}

async function recalculateInvoiceStatus(client, invoiceId) {
  if (!invoiceId) return null;
  const invRes = await client.query(
    `SELECT id, total_amount, status FROM invoices WHERE id = $1`,
    [invoiceId]
  );
  const invoice = invRes.rows[0];
  if (!invoice || invoice.status === 'Void') return invoice;

  const payRes = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE invoice_id = $1`,
    [invoiceId]
  );
  const paid = Number(payRes.rows[0].paid || 0);
  const total = Number(invoice.total_amount || 0);

  let nextStatus = 'Unpaid';
  if (total <= 0 || paid >= total) {
    nextStatus = 'Paid';
  } else if (paid > 0) {
    nextStatus = 'Partial';
  }

  await client.query(`UPDATE invoices SET status = $1 WHERE id = $2`, [nextStatus, invoiceId]);
  return { ...invoice, status: nextStatus, paid };
}

// ---------------- Dashboard ----------------
async function getDashboardStats() {
  const { rows } = await query(`
    SELECT
      (SELECT COUNT(*)::int FROM patients) AS patients,
      (SELECT COUNT(*)::int FROM treatments WHERE status = 'Ongoing') AS active_treatments,
      (SELECT COUNT(*)::int FROM treatments) AS treatments,
      (SELECT COUNT(*)::int FROM appointments WHERE appointment_date = CURRENT_DATE AND status NOT IN ('Cancelled')) AS today_appointments,
      (SELECT COUNT(*)::int FROM invoices WHERE status IN ('Unpaid', 'Partial')) AS open_invoices,
      (SELECT COALESCE(SUM(amount), 0)::numeric FROM payments) AS received,
      (SELECT COALESCE(SUM((t.agreed_fee - t.discount) - COALESCE(p.paid, 0)), 0)::numeric
       FROM treatments t
       LEFT JOIN (
         SELECT treatment_id, SUM(amount) AS paid
         FROM payments
         GROUP BY treatment_id
       ) p ON p.treatment_id = t.id
       WHERE t.status != 'Cancelled') AS balance
  `);
  return rows[0];
}

async function getTodayAppointments() {
  const { rows } = await query(`
    SELECT a.*, p.name AS patient_name, p.patient_code, p.phone AS patient_phone
    FROM appointments a
    JOIN patients p ON p.id = a.patient_id
    WHERE a.appointment_date = CURRENT_DATE
    ORDER BY a.appointment_time ASC, a.id ASC
  `);
  return rows;
}

async function getRecentPayments(limit = 6) {
  const { rows } = await query(
    `SELECT p.*, pt.id AS patient_id, pt.name AS patient_name, pt.patient_code, t.treatment_name
     FROM payments p
     JOIN treatments t ON t.id = p.treatment_id
     JOIN patients pt ON pt.id = t.patient_id
     ORDER BY p.payment_date DESC, p.id DESC
     LIMIT $1`,
    [limit]
  );
  return rows;
}

// ---------------- Patients ----------------
async function listPatients(search = '') {
  const q = `%${search.trim()}%`;
  const { rows } = await query(
    `SELECT p.*,
      (SELECT COUNT(*)::int FROM treatments t WHERE t.patient_id = p.id) AS treatment_count,
      (SELECT COUNT(*)::int FROM appointments a WHERE a.patient_id = p.id AND a.appointment_date >= CURRENT_DATE AND a.status IN ('Scheduled', 'Confirmed')) AS upcoming_appointments,
      COALESCE((
        SELECT SUM((t.agreed_fee - t.discount) - COALESCE(pay.paid, 0))
        FROM treatments t
        LEFT JOIN (SELECT treatment_id, SUM(amount) AS paid FROM payments GROUP BY treatment_id) pay ON pay.treatment_id = t.id
        WHERE t.patient_id = p.id AND t.status != 'Cancelled'
      ), 0)::numeric AS outstanding_balance
     FROM patients p
     WHERE p.name ILIKE $1 OR p.patient_code ILIKE $1 OR COALESCE(p.phone, '') ILIKE $1 OR COALESCE(p.email, '') ILIKE $1
     ORDER BY p.id DESC`,
    [q]
  );
  return rows;
}

async function getNextPatientCode() {
  const { rows } = await query(
    `SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM patients`
  );
  return `P-${String(rows[0].next_id).padStart(3, '0')}`;
}

async function getPatientById(id) {
  const { rows } = await query(`SELECT * FROM patients WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function createPatient(data) {
  const { rows } = await query(
    `INSERT INTO patients (patient_code, name, phone, email, gender, date_of_birth, address, medical_alerts, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      data.patient_code.trim().toUpperCase(),
      data.name.trim(),
      data.phone || null,
      data.email || null,
      data.gender || null,
      data.date_of_birth || null,
      data.address || null,
      data.medical_alerts || null,
      data.notes || null
    ]
  );
  return rows[0];
}

async function updatePatient(id, data) {
  const { rows } = await query(
    `UPDATE patients
     SET name = $1, phone = $2, email = $3, gender = $4, date_of_birth = $5,
         address = $6, medical_alerts = $7, notes = $8
     WHERE id = $9
     RETURNING *`,
    [
      data.name.trim(),
      data.phone || null,
      data.email || null,
      data.gender || null,
      data.date_of_birth || null,
      data.address || null,
      data.medical_alerts || null,
      data.notes || null,
      id
    ]
  );
  return rows[0] || null;
}

async function deletePatient(id) {
  const { rowCount } = await query(`DELETE FROM patients WHERE id = $1`, [id]);
  return rowCount > 0;
}

// ---------------- Treatment Catalog ----------------
async function listCatalog(activeOnly = false) {
  const where = activeOnly ? 'WHERE is_active = TRUE' : '';
  const { rows } = await query(
    `SELECT * FROM treatment_catalog ${where} ORDER BY category ASC, name ASC`
  );
  return rows;
}

async function getCatalogItemById(id) {
  const { rows } = await query(`SELECT * FROM treatment_catalog WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function createCatalogItem(data) {
  const { rows } = await query(
    `INSERT INTO treatment_catalog (code, name, category, default_fee, duration_minutes, description, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [
      data.code.trim().toUpperCase(),
      data.name.trim(),
      data.category || 'Dental',
      Number(data.default_fee || 0),
      Number(data.duration_minutes || 30),
      data.description || null,
      data.is_active !== false
    ]
  );
  return rows[0];
}

async function updateCatalogItem(id, data) {
  const { rows } = await query(
    `UPDATE treatment_catalog
     SET code = $1, name = $2, category = $3, default_fee = $4,
         duration_minutes = $5, description = $6, is_active = $7
     WHERE id = $8
     RETURNING *`,
    [
      data.code.trim().toUpperCase(),
      data.name.trim(),
      data.category || 'Dental',
      Number(data.default_fee || 0),
      Number(data.duration_minutes || 30),
      data.description || null,
      Boolean(data.is_active),
      id
    ]
  );
  return rows[0] || null;
}

async function deleteCatalogItem(id) {
  const { rowCount } = await query(`DELETE FROM treatment_catalog WHERE id = $1`, [id]);
  return rowCount > 0;
}

// ---------------- Appointments ----------------
async function listAppointments({ date = '', status = '', q = '' } = {}) {
  const conditions = [];
  const params = [];

  if (date) {
    params.push(date);
    conditions.push(`a.appointment_date = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`a.status = $${params.length}`);
  }
  if (q.trim()) {
    params.push(`%${q.trim()}%`);
    const idx = params.length;
    conditions.push(`(p.name ILIKE $${idx} OR p.patient_code ILIKE $${idx} OR a.reason ILIKE $${idx} OR a.doctor_name ILIKE $${idx})`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await query(
    `SELECT a.*, p.name AS patient_name, p.patient_code, p.phone AS patient_phone,
            tc.name AS service_name
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     LEFT JOIN treatment_catalog tc ON tc.id = a.catalog_id
     ${where}
     ORDER BY a.appointment_date DESC, a.appointment_time ASC, a.id DESC`,
    params
  );
  return rows;
}

async function listPatientAppointments(patientId) {
  const { rows } = await query(
    `SELECT a.*, tc.name AS service_name
     FROM appointments a
     LEFT JOIN treatment_catalog tc ON tc.id = a.catalog_id
     WHERE a.patient_id = $1
     ORDER BY a.appointment_date DESC, a.appointment_time DESC`,
    [patientId]
  );
  return rows;
}

async function createAppointment(data) {
  const { rows } = await query(
    `INSERT INTO appointments (patient_id, catalog_id, appointment_date, appointment_time, doctor_name, reason, status, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      Number(data.patient_id),
      data.catalog_id ? Number(data.catalog_id) : null,
      data.appointment_date,
      data.appointment_time,
      (data.doctor_name || 'Dr. Asha').trim(),
      data.reason.trim(),
      data.status || 'Scheduled',
      data.notes || null
    ]
  );
  return rows[0];
}

async function updateAppointmentStatus(id, status) {
  const { rows } = await query(
    `UPDATE appointments SET status = $1 WHERE id = $2 RETURNING *`,
    [status, id]
  );
  return rows[0] || null;
}

async function deleteAppointment(id) {
  const { rowCount } = await query(`DELETE FROM appointments WHERE id = $1`, [id]);
  return rowCount > 0;
}

// ---------------- Treatments ----------------
async function listPatientTreatments(patientId) {
  const { rows } = await query(
    `SELECT t.*,
      (t.agreed_fee - t.discount)::numeric AS net_fee,
      COALESCE(SUM(p.amount), 0)::numeric AS paid,
      ((t.agreed_fee - t.discount) - COALESCE(SUM(p.amount), 0))::numeric AS balance,
      (SELECT id FROM invoices i WHERE i.treatment_id = t.id ORDER BY i.id DESC LIMIT 1) AS invoice_id,
      (SELECT invoice_number FROM invoices i WHERE i.treatment_id = t.id ORDER BY i.id DESC LIMIT 1) AS invoice_number
     FROM treatments t
     LEFT JOIN payments p ON p.treatment_id = t.id
     WHERE t.patient_id = $1
     GROUP BY t.id
     ORDER BY t.id DESC`,
    [patientId]
  );
  return rows;
}

async function getTreatmentById(id) {
  const { rows } = await query(
    `SELECT t.*, p.id AS patient_id, p.name AS patient_name, p.patient_code, p.phone AS patient_phone,
            (t.agreed_fee - t.discount)::numeric AS net_fee,
            COALESCE((SELECT SUM(pay.amount) FROM payments pay WHERE pay.treatment_id = t.id), 0)::numeric AS paid,
            (SELECT id FROM invoices i WHERE i.treatment_id = t.id ORDER BY i.id DESC LIMIT 1) AS invoice_id
     FROM treatments t
     JOIN patients p ON p.id = t.patient_id
     WHERE t.id = $1`,
    [id]
  );
  const row = rows[0];
  if (!row) return null;
  row.balance = Number(row.net_fee) - Number(row.paid);
  return row;
}

async function createTreatment(patientId, data) {
  return withTransaction(async (client) => {
    const agreedFee = Number(data.agreed_fee || 0);
    const discount = Number(data.discount || 0);
    const netAmount = Math.max(0, agreedFee - discount);

    let treatmentName = (data.treatment_name || '').trim();
    const catalogId = data.catalog_id ? Number(data.catalog_id) : null;
    if (!treatmentName && catalogId) {
      const cat = await client.query(`SELECT name FROM treatment_catalog WHERE id = $1`, [catalogId]);
      if (cat.rows[0]) treatmentName = cat.rows[0].name;
    }

    const trRes = await client.query(
      `INSERT INTO treatments (patient_id, catalog_id, treatment_name, agreed_fee, discount, start_date, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        Number(patientId),
        catalogId,
        treatmentName,
        agreedFee,
        discount,
        data.start_date || new Date().toISOString().slice(0, 10),
        data.status || 'Ongoing',
        data.notes || null
      ]
    );
    const treatment = trRes.rows[0];

    const invoiceNumber = await generateDocNumber(client, 'invoices', 'invoice_number', 'INV');
    const initialStatus = netAmount === 0 ? 'Paid' : 'Unpaid';
    const invRes = await client.query(
      `INSERT INTO invoices (invoice_number, patient_id, treatment_id, issue_date, subtotal, discount, total_amount, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        invoiceNumber,
        Number(patientId),
        treatment.id,
        treatment.start_date,
        agreedFee,
        discount,
        netAmount,
        initialStatus,
        `Invoice for ${treatmentName}`
      ]
    );

    return { treatment, invoice: invRes.rows[0] };
  });
}

async function updateTreatment(id, data) {
  return withTransaction(async (client) => {
    const agreedFee = Number(data.agreed_fee || 0);
    const discount = Number(data.discount || 0);
    const netAmount = Math.max(0, agreedFee - discount);

    const trRes = await client.query(
      `UPDATE treatments
       SET treatment_name = $1, agreed_fee = $2, discount = $3, start_date = $4, status = $5, notes = $6
       WHERE id = $7
       RETURNING *`,
      [
        data.treatment_name.trim(),
        agreedFee,
        discount,
        data.start_date,
        data.status,
        data.notes || null,
        id
      ]
    );
    const treatment = trRes.rows[0];
    if (!treatment) return null;

    const invRes = await client.query(
      `SELECT id FROM invoices WHERE treatment_id = $1 ORDER BY id DESC LIMIT 1`,
      [id]
    );
    if (invRes.rows[0]) {
      const invId = invRes.rows[0].id;
      await client.query(
        `UPDATE invoices SET subtotal = $1, discount = $2, total_amount = $3 WHERE id = $4`,
        [agreedFee, discount, netAmount, invId]
      );
      await recalculateInvoiceStatus(client, invId);
    }

    return treatment;
  });
}

async function deleteTreatment(id) {
  const { rowCount } = await query(`DELETE FROM treatments WHERE id = $1`, [id]);
  return rowCount > 0;
}

// ---------------- Invoices ----------------
async function listInvoices({ status = '', q = '' } = {}) {
  const conditions = [];
  const params = [];

  if (status) {
    params.push(status);
    conditions.push(`i.status = $${params.length}`);
  }
  if (q.trim()) {
    params.push(`%${q.trim()}%`);
    const idx = params.length;
    conditions.push(`(i.invoice_number ILIKE $${idx} OR p.name ILIKE $${idx} OR p.patient_code ILIKE $${idx})`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await query(
    `SELECT i.*, p.name AS patient_name, p.patient_code, p.phone AS patient_phone,
            t.treatment_name,
            COALESCE(SUM(pay.amount), 0)::numeric AS paid_amount,
            (i.total_amount - COALESCE(SUM(pay.amount), 0))::numeric AS balance_due
     FROM invoices i
     JOIN patients p ON p.id = i.patient_id
     LEFT JOIN treatments t ON t.id = i.treatment_id
     LEFT JOIN payments pay ON pay.invoice_id = i.id
     ${where}
     GROUP BY i.id, p.id, t.id
     ORDER BY i.issue_date DESC, i.id DESC`,
    params
  );
  return rows;
}

async function listPatientInvoices(patientId) {
  const { rows } = await query(
    `SELECT i.*, t.treatment_name,
            COALESCE(SUM(pay.amount), 0)::numeric AS paid_amount,
            (i.total_amount - COALESCE(SUM(pay.amount), 0))::numeric AS balance_due
     FROM invoices i
     LEFT JOIN treatments t ON t.id = i.treatment_id
     LEFT JOIN payments pay ON pay.invoice_id = i.id
     WHERE i.patient_id = $1
     GROUP BY i.id, t.id
     ORDER BY i.issue_date DESC, i.id DESC`,
    [patientId]
  );
  return rows;
}

async function getInvoiceById(id) {
  const { rows } = await query(
    `SELECT i.*, p.name AS patient_name, p.patient_code, p.phone AS patient_phone,
            p.email AS patient_email, p.address AS patient_address,
            t.treatment_name, t.status AS treatment_status
     FROM invoices i
     JOIN patients p ON p.id = i.patient_id
     LEFT JOIN treatments t ON t.id = i.treatment_id
     WHERE i.id = $1`,
    [id]
  );
  const invoice = rows[0];
  if (!invoice) return null;

  const payRes = await query(
    `SELECT * FROM payments WHERE invoice_id = $1 ORDER BY payment_date ASC, id ASC`,
    [id]
  );
  const paidAmount = payRes.rows.reduce((sum, item) => sum + Number(item.amount), 0);
  return {
    ...invoice,
    payments: payRes.rows,
    paid_amount: paidAmount,
    balance_due: Number(invoice.total_amount) - paidAmount
  };
}

// ---------------- Payments & Receipts ----------------
async function listPayments({ q = '', method = '' } = {}) {
  const conditions = [];
  const params = [];

  if (method) {
    params.push(method);
    conditions.push(`p.method = $${params.length}`);
  }
  if (q.trim()) {
    params.push(`%${q.trim()}%`);
    const idx = params.length;
    conditions.push(
      `(p.receipt_number ILIKE $${idx} OR pt.name ILIKE $${idx} OR pt.patient_code ILIKE $${idx} OR t.treatment_name ILIKE $${idx})`
    );
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await query(
    `SELECT p.*, t.treatment_name, pt.id AS patient_id, pt.name AS patient_name, pt.patient_code,
            i.invoice_number
     FROM payments p
     JOIN treatments t ON t.id = p.treatment_id
     JOIN patients pt ON pt.id = t.patient_id
     LEFT JOIN invoices i ON i.id = p.invoice_id
     ${where}
     ORDER BY p.payment_date DESC, p.id DESC`,
    params
  );
  return rows;
}

async function listTreatmentPayments(treatmentId) {
  const { rows } = await query(
    `SELECT p.*, i.invoice_number
     FROM payments p
     LEFT JOIN invoices i ON i.id = p.invoice_id
     WHERE p.treatment_id = $1
     ORDER BY p.payment_date DESC, p.id DESC`,
    [treatmentId]
  );
  return rows;
}

async function getPaymentById(id) {
  const { rows } = await query(
    `SELECT p.*, t.treatment_name, t.agreed_fee, t.discount,
            pt.id AS patient_id, pt.name AS patient_name, pt.patient_code, pt.phone AS patient_phone,
            i.invoice_number, i.total_amount AS invoice_total
     FROM payments p
     JOIN treatments t ON t.id = p.treatment_id
     JOIN patients pt ON pt.id = t.patient_id
     LEFT JOIN invoices i ON i.id = p.invoice_id
     WHERE p.id = $1`,
    [id]
  );
  return rows[0] || null;
}

async function recordPayment(treatmentId, data) {
  return withTransaction(async (client) => {
    const trRes = await client.query(`SELECT * FROM treatments WHERE id = $1`, [treatmentId]);
    const treatment = trRes.rows[0];
    if (!treatment) return null;

    let invoiceId = data.invoice_id ? Number(data.invoice_id) : null;
    if (!invoiceId) {
      const invRes = await client.query(
        `SELECT id FROM invoices WHERE treatment_id = $1 AND status != 'Void' ORDER BY id DESC LIMIT 1`,
        [treatmentId]
      );
      invoiceId = invRes.rows[0] ? invRes.rows[0].id : null;
    }

    const receiptNumber = await generateDocNumber(client, 'payments', 'receipt_number', 'RCP');
    const payRes = await client.query(
      `INSERT INTO payments (receipt_number, treatment_id, invoice_id, amount, payment_date, method, reference_no, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        receiptNumber,
        Number(treatmentId),
        invoiceId,
        Number(data.amount),
        data.payment_date || new Date().toISOString().slice(0, 10),
        data.method || 'Cash',
        data.reference_no || null,
        data.note || null
      ]
    );

    if (invoiceId) {
      await recalculateInvoiceStatus(client, invoiceId);
    }

    return payRes.rows[0];
  });
}

async function deletePayment(id) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `DELETE FROM payments WHERE id = $1 RETURNING *`,
      [id]
    );
    const deleted = rows[0];
    if (!deleted) return false;
    if (deleted.invoice_id) {
      await recalculateInvoiceStatus(client, deleted.invoice_id);
    }
    return true;
  });
}

module.exports = {
  getDashboardStats,
  getTodayAppointments,
  getRecentPayments,
  listPatients,
  getNextPatientCode,
  getPatientById,
  createPatient,
  updatePatient,
  deletePatient,
  listCatalog,
  getCatalogItemById,
  createCatalogItem,
  updateCatalogItem,
  deleteCatalogItem,
  listAppointments,
  listPatientAppointments,
  createAppointment,
  updateAppointmentStatus,
  deleteAppointment,
  listPatientTreatments,
  getTreatmentById,
  createTreatment,
  updateTreatment,
  deleteTreatment,
  listInvoices,
  listPatientInvoices,
  getInvoiceById,
  listPayments,
  listTreatmentPayments,
  getPaymentById,
  recordPayment,
  deletePayment
};
