const { query, withTransaction } = require('./pool');
const { sanitizeForAudit, generateOtpCode, hashOtp, safeTokenEqual } = require('../lib/security');
const { normalizePakistaniPhone, formatPakistaniPhone } = require('../lib/phone');
const { normalizeCNIC } = require('../lib/cnic');
const { formatDateInput, todayISO } = require('../lib/formatters');

const DOC_SEQ_TARGETS = {
  INV: { table: 'invoices', column: 'invoice_number', prefix: 'INV' },
  RCP: { table: 'payments', column: 'receipt_number', prefix: 'RCP' }
};

async function generateDocNumber(client, kind) {
  const target = DOC_SEQ_TARGETS[kind];
  if (!target) throw new Error(`Unsupported document sequence kind: ${kind}`);

  const year = new Date().getFullYear();
  const likePattern = `${target.prefix}-${year}-%`;
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(CAST(SPLIT_PART(${target.column}, '-', 3) AS INTEGER)), 0) AS max_seq
     FROM ${target.table}
     WHERE ${target.column} LIKE $1`,
    [likePattern]
  );
  const nextSeq = Number(rows[0].max_seq || 0) + 1;
  return `${target.prefix}-${year}-${String(nextSeq).padStart(4, '0')}`;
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

// ---------------- Audit Logging ----------------
async function logAudit({
  user = null,
  action,
  entityType,
  entityId = null,
  summary,
  oldValues = null,
  newValues = null,
  ipAddress = null
}) {
  try {
    const cleanOld = oldValues ? sanitizeForAudit(oldValues) : null;
    const cleanNew = newValues ? sanitizeForAudit(newValues) : null;
    await query(
      `INSERT INTO audit_logs
         (user_id, actor_name, actor_role, action, entity_type, entity_id, summary, old_values, new_values, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10)`,
      [
        user ? user.id : null,
        user ? user.full_name : 'System',
        user ? user.role : 'System',
        action,
        entityType,
        entityId ? Number(entityId) : null,
        summary,
        cleanOld ? JSON.stringify(cleanOld) : null,
        cleanNew ? JSON.stringify(cleanNew) : null,
        ipAddress || null
      ]
    );
  } catch (err) {
    console.error('Audit log error:', err.message);
  }
}

async function listAuditLogs({
  action = '',
  entityType = '',
  userId = '',
  dateFrom = '',
  dateTo = '',
  q = '',
  limit = 40,
  offset = 0
} = {}) {
  const conditions = [];
  const params = [];

  if (action) {
    params.push(action);
    conditions.push(`a.action = $${params.length}`);
  }
  if (entityType) {
    params.push(entityType);
    conditions.push(`a.entity_type = $${params.length}`);
  }
  if (userId) {
    params.push(Number(userId));
    conditions.push(`a.user_id = $${params.length}`);
  }
  if (dateFrom) {
    params.push(dateFrom);
    conditions.push(`(a.created_at AT TIME ZONE 'Asia/Karachi')::date >= $${params.length}::date`);
  }
  if (dateTo) {
    params.push(dateTo);
    conditions.push(`(a.created_at AT TIME ZONE 'Asia/Karachi')::date <= $${params.length}::date`);
  }
  if (q.trim()) {
    params.push(`%${q.trim()}%`);
    const idx = params.length;
    conditions.push(`(a.summary ILIKE $${idx} OR COALESCE(a.actor_name, '') ILIKE $${idx} OR a.entity_type ILIKE $${idx})`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const countRes = await query(`SELECT COUNT(*)::int AS total FROM audit_logs a ${where}`, params);
  const total = countRes.rows[0].total;

  params.push(limit);
  const limitIdx = params.length;
  params.push(offset);
  const offsetIdx = params.length;

  const { rows } = await query(
    `SELECT a.*, u.username AS actor_username
     FROM audit_logs a
     LEFT JOIN users u ON u.id = a.user_id
     ${where}
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    params
  );

  return { rows, total };
}

// ---------------- Users & Auth ----------------
async function findUserForLogin(identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return null;

  let normalizedPhone = null;
  try {
    normalizedPhone = normalizePakistaniPhone(raw);
  } catch {
    normalizedPhone = null;
  }

  const { rows } = await query(
    `SELECT * FROM users
     WHERE LOWER(username) = LOWER($1)
        OR LOWER(COALESCE(email, '')) = LOWER($1)
        OR ($2::text IS NOT NULL AND phone = $2)
     LIMIT 1`,
    [raw, normalizedPhone]
  );
  return rows[0] || null;
}

async function getUserById(id) {
  const { rows } = await query(
    `SELECT id, username, full_name, email, phone, role, is_active, phone_verified,
            must_change_password, patient_id, last_login_at, created_at, updated_at
     FROM users
     WHERE id = $1`,
    [id]
  );
  return rows[0] || null;
}

async function getUserByPatientId(patientId) {
  const { rows } = await query(
    `SELECT id, username, full_name, email, phone, role, is_active, phone_verified, must_change_password, patient_id
     FROM users
     WHERE patient_id = $1`,
    [patientId]
  );
  return rows[0] || null;
}

async function getUserWithSecretById(id) {
  const { rows } = await query(`SELECT * FROM users WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function listUsers({ role = '', status = '', q = '' } = {}) {
  const conditions = [];
  const params = [];

  if (role) {
    params.push(role);
    conditions.push(`u.role = $${params.length}`);
  }
  if (status === 'active') {
    conditions.push(`u.is_active = TRUE`);
  } else if (status === 'disabled') {
    conditions.push(`u.is_active = FALSE`);
  }
  if (q.trim()) {
    params.push(`%${q.trim()}%`);
    const idx = params.length;
    conditions.push(`(u.username ILIKE $${idx} OR u.full_name ILIKE $${idx} OR COALESCE(u.email, '') ILIKE $${idx} OR COALESCE(u.phone, '') ILIKE $${idx})`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await query(
    `SELECT u.id, u.username, u.full_name, u.email, u.phone, u.role, u.is_active,
            u.must_change_password, u.patient_id, u.last_login_at, u.created_at,
            p.patient_code
     FROM users u
     LEFT JOIN patients p ON p.id = u.patient_id
     ${where}
     ORDER BY u.id ASC`,
    params
  );
  return rows;
}

async function listDoctors() {
  const { rows } = await query(
    `SELECT id, username, full_name, email, phone
     FROM users
     WHERE role = 'Doctor' AND is_active = TRUE
     ORDER BY full_name ASC`
  );
  return rows;
}

async function createUser(data) {
  const { rows } = await query(
    `INSERT INTO users (username, full_name, email, phone, password_hash, role, is_active, must_change_password, patient_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, username, full_name, email, phone, role, is_active, must_change_password, patient_id, created_at`,
    [
      data.username.trim().toLowerCase(),
      data.full_name.trim(),
      data.email ? data.email.trim().toLowerCase() : null,
      data.phone || null,
      data.password_hash,
      data.role,
      data.is_active !== false,
      Boolean(data.must_change_password),
      data.patient_id ? Number(data.patient_id) : null
    ]
  );
  return rows[0];
}

async function updateUser(id, data) {
  const { rows } = await query(
    `UPDATE users
     SET full_name = $1, email = $2, phone = $3, role = $4, is_active = $5, must_change_password = $6
     WHERE id = $7
     RETURNING id, username, full_name, email, phone, role, is_active, must_change_password, patient_id, updated_at`,
    [
      data.full_name.trim(),
      data.email ? data.email.trim().toLowerCase() : null,
      data.phone || null,
      data.role,
      Boolean(data.is_active),
      Boolean(data.must_change_password),
      id
    ]
  );
  return rows[0] || null;
}

async function setUserPassword(id, passwordHash, mustChangePassword = false) {
  const { rows } = await query(
    `UPDATE users
     SET password_hash = $1, must_change_password = $2
     WHERE id = $3
     RETURNING id, username, full_name, role, must_change_password`,
    [passwordHash, Boolean(mustChangePassword), id]
  );
  return rows[0] || null;
}

async function toggleUserActive(id, isActive) {
  const { rows } = await query(
    `UPDATE users
     SET is_active = $1
     WHERE id = $2
     RETURNING id, username, full_name, role, is_active`,
    [Boolean(isActive), id]
  );
  return rows[0] || null;
}

async function touchLastLogin(id) {
  await query(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [id]);
}

async function nextPatientCodeInTx(client) {
  const { rows } = await client.query(`SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM patients`);
  let seq = Number(rows[0].next_id || 1);
  // Guarantee uniqueness even if custom codes exist
  while (true) {
    const candidate = `P-${String(seq).padStart(3, '0')}`;
    const check = await client.query(`SELECT 1 FROM patients WHERE patient_code = $1`, [candidate]);
    if (check.rows.length === 0) return candidate;
    seq += 1;
  }
}

async function nextPatientUsernameInTx(client, normalizedPhone) {
  const base = normalizedPhone;
  const check = await client.query(`SELECT 1 FROM users WHERE username = $1`, [base]);
  if (check.rows.length === 0) return base;
  let suffix = 2;
  while (true) {
    const candidate = `${base}_${suffix}`;
    const c2 = await client.query(`SELECT 1 FROM users WHERE username = $1`, [candidate]);
    if (c2.rows.length === 0) return candidate;
    suffix += 1;
  }
}

/**
 * Self-registration for Patients with 6-digit OTP (5-min expiry).
 * Enforces 1-to-1 patient <-> user linkage and prevents duplicate accounts by mobile number.
 */
async function registerPatientWithOtp(data) {
  const normalizedPhone = normalizePakistaniPhone(data.phone, { required: true });
  const normalizedCnic = normalizeCNIC(data.cnic);

  return withTransaction(async (client) => {
    const existingUserRes = await client.query(
      `SELECT * FROM users WHERE phone = $1 LIMIT 1`,
      [normalizedPhone]
    );
    const existingUser = existingUserRes.rows[0];

    if (existingUser && (existingUser.is_active || existingUser.phone_verified || existingUser.role !== 'Patient')) {
      const err = new Error('An account with this mobile number already exists. Please sign in instead.');
      err.code = 'DUPLICATE_MOBILE';
      throw err;
    }

    const otpCode = generateOtpCode();
    const otpHash = hashOtp(otpCode);

    if (existingUser && !existingUser.is_active && existingUser.role === 'Patient') {
      // Pending unverified account: update details and issue a fresh OTP respecting resend limit
      const latestOtpRes = await client.query(
        `SELECT * FROM otp_verifications
         WHERE user_id = $1 AND purpose = 'register'
         ORDER BY created_at DESC LIMIT 1`,
        [existingUser.id]
      );
      const latestOtp = latestOtpRes.rows[0];
      const currentResends = latestOtp ? Number(latestOtp.resend_count || 0) : 0;

      if (latestOtp && currentResends >= 3 && new Date(latestOtp.expires_at) > new Date()) {
        const err = new Error('Maximum OTP resend limit (3) reached. Please enter the code sent to you or try again after it expires.');
        err.code = 'OTP_RESEND_LIMIT';
        err.userId = existingUser.id;
        throw err;
      }

      if (existingUser.patient_id) {
        await client.query(
          `UPDATE patients
           SET name = $1, cnic = $2, date_of_birth = $3, gender = $4, address = $5, email = COALESCE($6, email)
           WHERE id = $7`,
          [
            data.full_name.trim(),
            normalizedCnic,
            data.date_of_birth || null,
            data.gender || null,
            data.address || null,
            data.email || null,
            existingUser.patient_id
          ]
        );
      }

      await client.query(
        `UPDATE users SET full_name = $1, password_hash = $2, email = COALESCE($3, email) WHERE id = $4`,
        [data.full_name.trim(), data.password_hash, data.email || null, existingUser.id]
      );

      const nextResendCount = latestOtp && new Date(latestOtp.expires_at) > new Date() ? currentResends + 1 : 0;
      await client.query(
        `INSERT INTO otp_verifications (user_id, phone, purpose, otp_hash, expires_at, resend_count, attempt_count)
         VALUES ($1, $2, 'register', $3, NOW() + INTERVAL '5 minutes', $4, 0)`,
        [existingUser.id, normalizedPhone, otpHash, nextResendCount]
      );

      return {
        user: { ...existingUser, full_name: data.full_name.trim() },
        patientId: existingUser.patient_id,
        otpCode,
        resendCount: nextResendCount
      };
    }

    // Check if an unlinked patient record already exists for this mobile number
    const existingPatientRes = await client.query(
      `SELECT p.*, u.id AS linked_user_id
       FROM patients p
       LEFT JOIN users u ON u.patient_id = p.id
       WHERE p.phone = $1
       LIMIT 1`,
      [normalizedPhone]
    );
    let patient = existingPatientRes.rows[0];
    if (patient && patient.linked_user_id) {
      const err = new Error('This patient record is already linked to an active account.');
      err.code = 'DUPLICATE_MOBILE';
      throw err;
    }

    if (!patient) {
      const patientCode = await nextPatientCodeInTx(client);
      const patRes = await client.query(
        `INSERT INTO patients (patient_code, name, phone, cnic, email, gender, date_of_birth, address)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          patientCode,
          data.full_name.trim(),
          normalizedPhone,
          normalizedCnic,
          data.email || null,
          data.gender || null,
          data.date_of_birth || null,
          data.address || null
        ]
      );
      patient = patRes.rows[0];
    } else {
      await client.query(
        `UPDATE patients
         SET name = $1, cnic = COALESCE($2, cnic), gender = COALESCE($3, gender),
             date_of_birth = COALESCE($4, date_of_birth), address = COALESCE($5, address)
         WHERE id = $6`,
        [
          data.full_name.trim(),
          normalizedCnic,
          data.gender || null,
          data.date_of_birth || null,
          data.address || null,
          patient.id
        ]
      );
    }

    const username = await nextPatientUsernameInTx(client, normalizedPhone);
    const userRes = await client.query(
      `INSERT INTO users
         (username, full_name, email, phone, password_hash, role, is_active, phone_verified, must_change_password, patient_id)
       VALUES ($1, $2, $3, $4, $5, 'Patient', FALSE, FALSE, FALSE, $6)
       RETURNING id, username, full_name, email, phone, role, is_active, phone_verified, patient_id`,
      [username, data.full_name.trim(), data.email || null, normalizedPhone, data.password_hash, patient.id]
    );
    const user = userRes.rows[0];

    await client.query(
      `INSERT INTO otp_verifications (user_id, phone, purpose, otp_hash, expires_at, resend_count, attempt_count)
       VALUES ($1, $2, 'register', $3, NOW() + INTERVAL '5 minutes', 0, 0)`,
      [user.id, normalizedPhone, otpHash]
    );

    return { user, patient, patientId: patient.id, otpCode, resendCount: 0 };
  });
}

async function getPendingOtpStatus(userId, purpose = 'register') {
  const userRes = await query(
    `SELECT id, username, full_name, phone, role, is_active, phone_verified, patient_id
     FROM users WHERE id = $1`,
    [userId]
  );
  const user = userRes.rows[0];
  if (!user) return null;

  const otpRes = await query(
    `SELECT id, phone, purpose, expires_at, resend_count, attempt_count, verified_at, created_at,
            (expires_at <= NOW()) AS is_expired
     FROM otp_verifications
     WHERE user_id = $1 AND purpose = $2
     ORDER BY created_at DESC LIMIT 1`,
    [userId, purpose]
  );

  return { user, otp: otpRes.rows[0] || null };
}

async function verifyPatientOtp(userId, rawOtpCode) {
  const otpCode = String(rawOtpCode || '').trim();
  if (!/^\d{6}$/.test(otpCode)) {
    return { ok: false, error: 'Please enter a valid 6-digit verification code.' };
  }

  return withTransaction(async (client) => {
    const userRes = await client.query(`SELECT * FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    const user = userRes.rows[0];
    if (!user) return { ok: false, error: 'Registration record not found.' };
    if (user.is_active && user.phone_verified) {
      return { ok: true, alreadyVerified: true, user };
    }

    const otpRes = await client.query(
      `SELECT * FROM otp_verifications
       WHERE user_id = $1 AND purpose = 'register'
       ORDER BY created_at DESC LIMIT 1
       FOR UPDATE`,
      [userId]
    );
    const otpRecord = otpRes.rows[0];
    if (!otpRecord || otpRecord.verified_at) {
      return { ok: false, error: 'No active OTP found. Please click Resend OTP.' };
    }
    if (new Date(otpRecord.expires_at) <= new Date()) {
      return { ok: false, error: 'This OTP has expired (5-minute limit). Please click Resend OTP.' };
    }
    if (Number(otpRecord.attempt_count) >= 5) {
      return { ok: false, error: 'Too many invalid OTP attempts. Please request a new OTP.' };
    }

    const incomingHash = hashOtp(otpCode);
    if (!safeTokenEqual(incomingHash, otpRecord.otp_hash)) {
      await client.query(
        `UPDATE otp_verifications SET attempt_count = attempt_count + 1 WHERE id = $1`,
        [otpRecord.id]
      );
      return { ok: false, error: 'Incorrect 6-digit OTP code. Please try again.' };
    }

    await client.query(`UPDATE otp_verifications SET verified_at = NOW() WHERE id = $1`, [otpRecord.id]);
    const updatedUserRes = await client.query(
      `UPDATE users SET is_active = TRUE, phone_verified = TRUE WHERE id = $1
       RETURNING id, username, full_name, email, phone, role, is_active, phone_verified, patient_id`,
      [userId]
    );

    return { ok: true, user: updatedUserRes.rows[0] };
  });
}

async function resendPatientOtp(userId) {
  return withTransaction(async (client) => {
    const userRes = await client.query(`SELECT * FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    const user = userRes.rows[0];
    if (!user) return { ok: false, error: 'Registration record not found.' };
    if (user.is_active && user.phone_verified) {
      return { ok: false, error: 'Account is already verified. Please sign in.' };
    }

    const otpRes = await client.query(
      `SELECT * FROM otp_verifications
       WHERE user_id = $1 AND purpose = 'register'
       ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );
    const latest = otpRes.rows[0];
    const currentResends = latest ? Number(latest.resend_count || 0) : 0;
    if (currentResends >= 3) {
      return { ok: false, error: 'Maximum 3 OTP resend attempts reached. Please contact clinic reception for help.' };
    }

    const otpCode = generateOtpCode();
    const otpHash = hashOtp(otpCode);
    const nextResend = currentResends + 1;

    await client.query(
      `INSERT INTO otp_verifications (user_id, phone, purpose, otp_hash, expires_at, resend_count, attempt_count)
       VALUES ($1, $2, 'register', $3, NOW() + INTERVAL '5 minutes', $4, 0)`,
      [user.id, user.phone, otpHash, nextResend]
    );

    return { ok: true, user, otpCode, resendCount: nextResend, remainingResends: 3 - nextResend };
  });
}

async function createWalkInPatientWithAccount(data) {
  const normalizedPhone = data.phone ? normalizePakistaniPhone(data.phone) : null;
  const normalizedCnic = normalizeCNIC(data.cnic);

  return withTransaction(async (client) => {
    if (normalizedPhone && data.create_account) {
      const dupUser = await client.query(`SELECT id FROM users WHERE phone = $1 LIMIT 1`, [normalizedPhone]);
      if (dupUser.rows.length > 0) {
        const err = new Error('A user account with this mobile number already exists.');
        err.code = 'DUPLICATE_MOBILE';
        throw err;
      }
    }

    const patRes = await client.query(
      `INSERT INTO patients (patient_code, name, phone, cnic, email, gender, date_of_birth, address, medical_alerts, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        data.patient_code.trim().toUpperCase(),
        data.name.trim(),
        normalizedPhone,
        normalizedCnic,
        data.email || null,
        data.gender || null,
        data.date_of_birth || null,
        data.address || null,
        data.medical_alerts || null,
        data.notes || null
      ]
    );
    const patient = patRes.rows[0];

    let user = null;
    if (data.create_account) {
      if (!normalizedPhone) {
        throw new Error('Mobile number is required to create a patient portal account.');
      }
      const username = await nextPatientUsernameInTx(client, normalizedPhone);
      const userRes = await client.query(
        `INSERT INTO users
           (username, full_name, email, phone, password_hash, role, is_active, phone_verified, must_change_password, patient_id)
         VALUES ($1, $2, $3, $4, $5, 'Patient', TRUE, TRUE, TRUE, $6)
         RETURNING id, username, full_name, email, phone, role, is_active, phone_verified, must_change_password, patient_id`,
        [username, patient.name, patient.email, normalizedPhone, data.password_hash, patient.id]
      );
      user = userRes.rows[0];
    }

    return { patient, user };
  });
}

async function createAccountForExistingPatient(patientId, passwordHash) {
  return withTransaction(async (client) => {
    const patRes = await client.query(`SELECT * FROM patients WHERE id = $1 FOR UPDATE`, [patientId]);
    const patient = patRes.rows[0];
    if (!patient) throw new Error('Patient not found.');
    if (!patient.phone) {
      throw new Error('Add a Pakistani mobile number to this patient before creating a portal account.');
    }

    const linkedRes = await client.query(`SELECT id FROM users WHERE patient_id = $1`, [patientId]);
    if (linkedRes.rows.length > 0) {
      throw new Error('This patient already has a portal account.');
    }

    const dupPhone = await client.query(`SELECT id FROM users WHERE phone = $1`, [patient.phone]);
    if (dupPhone.rows.length > 0) {
      throw new Error('Another user account already uses this mobile number.');
    }

    const username = await nextPatientUsernameInTx(client, patient.phone);
    const userRes = await client.query(
      `INSERT INTO users
         (username, full_name, email, phone, password_hash, role, is_active, phone_verified, must_change_password, patient_id)
       VALUES ($1, $2, $3, $4, $5, 'Patient', TRUE, TRUE, TRUE, $6)
       RETURNING id, username, full_name, email, phone, role, is_active, phone_verified, must_change_password, patient_id`,
      [username, patient.name, patient.email, patient.phone, passwordHash, patient.id]
    );
    return { patient, user: userRes.rows[0] };
  });
}

async function updatePatientSelfProfile(patientId, userId, data) {
  return withTransaction(async (client) => {
    const normalizedCnic = normalizeCNIC(data.cnic);
    const patRes = await client.query(
      `UPDATE patients
       SET name = $1, email = $2, cnic = $3, gender = $4, date_of_birth = $5, address = $6
       WHERE id = $7
       RETURNING *`,
      [
        data.name.trim(),
        data.email || null,
        normalizedCnic,
        data.gender || null,
        data.date_of_birth || null,
        data.address || null,
        patientId
      ]
    );
    const patient = patRes.rows[0];
    if (!patient) return null;

    await client.query(
      `UPDATE users SET full_name = $1, email = $2 WHERE id = $3`,
      [data.name.trim(), data.email || null, userId]
    );
    return patient;
  });
}

async function cancelPatientAppointment(appointmentId, patientId) {
  const { rows } = await query(
    `UPDATE appointments
     SET status = 'Cancelled'
     WHERE id = $1 AND patient_id = $2 AND status IN ('Scheduled', 'Confirmed')
     RETURNING *`,
    [appointmentId, patientId]
  );
  return rows[0] || null;
}

// ---------------- Dashboard ----------------
async function getDashboardStats(doctorUser = null) {
  const today = todayISO();
  if (doctorUser && doctorUser.role === 'Doctor') {
    const { rows } = await query(
      `SELECT
        (SELECT COUNT(*)::int FROM patients) AS patients,
        (SELECT COUNT(*)::int FROM treatments WHERE status = 'Ongoing' AND (doctor_id = $1 OR doctor_id IS NULL)) AS active_treatments,
        (SELECT COUNT(*)::int FROM treatments WHERE doctor_id = $1 OR doctor_id IS NULL) AS treatments,
        (SELECT COUNT(*)::int FROM appointments
         WHERE appointment_date = $2::date
           AND status NOT IN ('Cancelled')
           AND (doctor_id = $1 OR LOWER(doctor_name) = LOWER($3))) AS today_appointments,
        0::int AS open_invoices,
        0::numeric AS received,
        0::numeric AS balance`,
      [doctorUser.id, today, doctorUser.full_name]
    );
    return rows[0];
  }

  const { rows } = await query(
    `SELECT
      (SELECT COUNT(*)::int FROM patients) AS patients,
      (SELECT COUNT(*)::int FROM treatments WHERE status = 'Ongoing') AS active_treatments,
      (SELECT COUNT(*)::int FROM treatments) AS treatments,
      (SELECT COUNT(*)::int FROM appointments WHERE appointment_date = $1::date AND status NOT IN ('Cancelled')) AS today_appointments,
      (SELECT COUNT(*)::int FROM invoices WHERE status IN ('Unpaid', 'Partial')) AS open_invoices,
      (SELECT COALESCE(SUM(amount), 0)::numeric FROM payments) AS received,
      (SELECT COALESCE(SUM((t.agreed_fee - t.discount) - COALESCE(p.paid, 0)), 0)::numeric
       FROM treatments t
       LEFT JOIN (
         SELECT treatment_id, SUM(amount) AS paid
         FROM payments
         GROUP BY treatment_id
       ) p ON p.treatment_id = t.id
       WHERE t.status != 'Cancelled') AS balance`,
    [today]
  );
  return rows[0];
}

async function getTodayAppointments(doctorUser = null) {
  const today = todayISO();
  if (doctorUser && doctorUser.role === 'Doctor') {
    const { rows } = await query(
      `SELECT a.*, p.name AS patient_name, p.patient_code, p.phone AS patient_phone
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       WHERE a.appointment_date = $1::date
         AND (a.doctor_id = $2 OR LOWER(a.doctor_name) = LOWER($3))
       ORDER BY COALESCE(a.token_number, 999999) ASC, a.appointment_time ASC, a.id ASC`,
      [today, doctorUser.id, doctorUser.full_name]
    );
    return rows;
  }

  const { rows } = await query(
    `SELECT a.*, p.name AS patient_name, p.patient_code, p.phone AS patient_phone
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     WHERE a.appointment_date = $1::date
     ORDER BY COALESCE(a.token_number, 999999) ASC, a.appointment_time ASC, a.id ASC`,
    [today]
  );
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
  const raw = search.trim();
  const q = `%${raw}%`;
  let phoneSearch = null;
  try {
    phoneSearch = raw ? `%${normalizePakistaniPhone(raw)}%` : null;
  } catch {
    phoneSearch = null;
  }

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
     WHERE p.name ILIKE $1
        OR p.patient_code ILIKE $1
        OR COALESCE(p.phone, '') ILIKE $1
        OR COALESCE(p.cnic, '') ILIKE $1
        OR ($2::text IS NOT NULL AND COALESCE(p.phone, '') ILIKE $2)
        OR COALESCE(p.email, '') ILIKE $1
     ORDER BY p.id DESC`,
    [q, phoneSearch]
  );
  return rows;
}

async function getNextPatientCode() {
  const { rows } = await query(`SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM patients`);
  return `P-${String(rows[0].next_id).padStart(3, '0')}`;
}

async function getPatientById(id) {
  const { rows } = await query(`SELECT * FROM patients WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function createPatient(data) {
  const normalizedPhone = data.phone ? normalizePakistaniPhone(data.phone) : null;
  const normalizedCnic = normalizeCNIC(data.cnic);
  const { rows } = await query(
    `INSERT INTO patients (patient_code, name, phone, cnic, email, gender, date_of_birth, address, medical_alerts, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      data.patient_code.trim().toUpperCase(),
      data.name.trim(),
      normalizedPhone,
      normalizedCnic,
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
  const normalizedPhone = data.phone ? normalizePakistaniPhone(data.phone) : null;
  const normalizedCnic = normalizeCNIC(data.cnic);
  const { rows } = await query(
    `UPDATE patients
     SET name = $1, phone = $2, cnic = $3, email = $4, gender = $5, date_of_birth = $6,
         address = $7, medical_alerts = $8, notes = $9
     WHERE id = $10
     RETURNING *`,
    [
      data.name.trim(),
      normalizedPhone,
      normalizedCnic,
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
  const { rows } = await query(`DELETE FROM patients WHERE id = $1 RETURNING *`, [id]);
  return rows[0] || null;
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
  const { rows } = await query(`DELETE FROM treatment_catalog WHERE id = $1 RETURNING *`, [id]);
  return rows[0] || null;
}

// ---------------- Appointments ----------------
async function listAppointments({ date = '', status = '', q = '', doctorUser = null } = {}) {
  const conditions = [];
  const params = [];

  if (doctorUser && doctorUser.role === 'Doctor') {
    params.push(doctorUser.id);
    const idIdx = params.length;
    params.push(doctorUser.full_name);
    const nameIdx = params.length;
    conditions.push(`(a.doctor_id = $${idIdx} OR LOWER(a.doctor_name) = LOWER($${nameIdx}))`);
  }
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

async function getAppointmentById(id) {
  const { rows } = await query(
    `SELECT a.*, p.name AS patient_name, p.patient_code, p.phone AS patient_phone
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     WHERE a.id = $1`,
    [id]
  );
  return rows[0] || null;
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
  return withTransaction(async (client) => {
    let doctorId = data.doctor_id ? Number(data.doctor_id) : null;
    let doctorName = (data.doctor_name || 'Dr. Asha').trim();

    if (doctorId) {
      const docRes = await client.query(`SELECT id, full_name FROM users WHERE id = $1 AND role = 'Doctor'`, [doctorId]);
      if (docRes.rows[0]) {
        doctorName = docRes.rows[0].full_name;
      }
    }

    // Serialize daily token generation per date
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, [`appt_token:${data.appointment_date}`]);
    const tokenRes = await client.query(
      `SELECT COALESCE(MAX(token_number), 0) + 1 AS next_token
       FROM appointments
       WHERE appointment_date = $1::date`,
      [data.appointment_date]
    );
    const tokenNumber = Number(tokenRes.rows[0].next_token || 1);

    const { rows } = await client.query(
      `INSERT INTO appointments
         (patient_id, catalog_id, doctor_id, appointment_date, appointment_time, doctor_name, reason, status, notes, token_number)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        Number(data.patient_id),
        data.catalog_id ? Number(data.catalog_id) : null,
        doctorId,
        data.appointment_date,
        data.appointment_time,
        doctorName,
        data.reason.trim(),
        data.status || 'Scheduled',
        data.notes || null,
        tokenNumber
      ]
    );
    return rows[0];
  });
}

async function updateAppointmentStatus(id, status) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE appointments SET status = $1 WHERE id = $2 RETURNING *`,
      [status, id]
    );
    const updated = rows[0];
    if (!updated) return null;

    let turnAlertTarget = null;
    const apptDateStr = formatDateInput(updated.appointment_date);
    if (status === 'Completed' && apptDateStr === todayISO()) {
      const queueRes = await client.query(
        `SELECT a.*, p.name AS patient_name, p.phone AS patient_phone, p.patient_code
         FROM appointments a
         JOIN patients p ON p.id = a.patient_id
         WHERE a.appointment_date = $1::date AND a.status != 'Cancelled'
         ORDER BY COALESCE(a.token_number, 999999) ASC, a.appointment_time ASC, a.id ASC`,
        [apptDateStr]
      );
      const queue = queueRes.rows;
      const idx = queue.findIndex((item) => item.id === updated.id);
      const candidate = idx !== -1 ? queue[idx + 2] : null;
      if (
        candidate &&
        ['Scheduled', 'Confirmed'].includes(candidate.status) &&
        !candidate.turn_notified
      ) {
        const markRes = await client.query(
          `UPDATE appointments
           SET turn_notified = TRUE, turn_notified_at = NOW()
           WHERE id = $1 AND turn_notified = FALSE
           RETURNING id`,
          [candidate.id]
        );
        if (markRes.rows.length > 0) {
          turnAlertTarget = candidate;
        }
      }
    }

    return { updated, turnAlertTarget };
  });
}

async function markAppointmentTurnNotified(id) {
  const { rows } = await query(
    `UPDATE appointments
     SET turn_notified = TRUE, turn_notified_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [id]
  );
  return rows[0] || null;
}

async function deleteAppointment(id) {
  const { rows } = await query(`DELETE FROM appointments WHERE id = $1 RETURNING *`, [id]);
  return rows[0] || null;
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
      `INSERT INTO treatments (patient_id, catalog_id, doctor_id, treatment_name, agreed_fee, discount, start_date, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        Number(patientId),
        catalogId,
        data.doctor_id ? Number(data.doctor_id) : null,
        treatmentName,
        agreedFee,
        discount,
        data.start_date || todayISO(),
        data.status || 'Ongoing',
        data.notes || null
      ]
    );
    const treatment = trRes.rows[0];

    const invoiceNumber = await generateDocNumber(client, 'INV');
    const initialStatus = netAmount === 0 ? 'Paid' : 'Unpaid';
    const invRes = await client.query(
      `INSERT INTO invoices (invoice_number, patient_id, treatment_id, issue_date, due_date, subtotal, discount, total_amount, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        invoiceNumber,
        Number(patientId),
        treatment.id,
        treatment.start_date,
        data.due_date || null,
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
        `UPDATE invoices SET subtotal = $1, discount = $2, total_amount = $3, due_date = COALESCE($4, due_date) WHERE id = $5`,
        [agreedFee, discount, netAmount, data.due_date || null, invId]
      );
      await recalculateInvoiceStatus(client, invId);
    }

    return treatment;
  });
}

async function deleteTreatment(id) {
  const { rows } = await query(`DELETE FROM treatments WHERE id = $1 RETURNING *`, [id]);
  return rows[0] || null;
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

async function listPatientPayments(patientId) {
  const { rows } = await query(
    `SELECT p.*, t.treatment_name, i.invoice_number
     FROM payments p
     JOIN treatments t ON t.id = p.treatment_id
     LEFT JOIN invoices i ON i.id = p.invoice_id
     WHERE t.patient_id = $1
     ORDER BY p.payment_date DESC, p.id DESC`,
    [patientId]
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

    const receiptNumber = await generateDocNumber(client, 'RCP');
    const payRes = await client.query(
      `INSERT INTO payments (receipt_number, treatment_id, invoice_id, amount, payment_date, method, reference_no, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        receiptNumber,
        Number(treatmentId),
        invoiceId,
        Number(data.amount),
        data.payment_date || todayISO(),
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
    if (!deleted) return null;
    if (deleted.invoice_id) {
      await recalculateInvoiceStatus(client, deleted.invoice_id);
    }
    return deleted;
  });
}

// ---------------- Phase 3: Reminders & WhatsApp Logs ----------------
async function getAppointmentsNeedingReminder(tomorrowDateStr) {
  const { rows } = await query(
    `SELECT a.*, p.id AS p_id, p.name AS patient_name, p.phone AS patient_phone, p.patient_code
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     WHERE a.appointment_date = $1::date
       AND a.status IN ('Scheduled', 'Confirmed')
       AND a.reminder_sent_at IS NULL
       AND p.phone IS NOT NULL
       AND TRIM(p.phone) <> ''
     ORDER BY a.appointment_time ASC`,
    [tomorrowDateStr]
  );
  return rows;
}

async function markAppointmentReminderSent(id) {
  await query(`UPDATE appointments SET reminder_sent_at = NOW() WHERE id = $1`, [id]);
}

async function getInvoicesNeedingDueReminder(todayStr, twoDaysAheadStr) {
  const { rows } = await query(
    `SELECT i.*, p.name AS patient_name, p.phone AS patient_phone, p.patient_code,
            COALESCE((SELECT SUM(pay.amount) FROM payments pay WHERE pay.invoice_id = i.id), 0)::numeric AS paid_amount,
            (i.total_amount - COALESCE((SELECT SUM(pay.amount) FROM payments pay WHERE pay.invoice_id = i.id), 0))::numeric AS balance_due,
            CASE
              WHEN i.due_date = $1::date THEN 'due_today'
              WHEN i.due_date = $2::date THEN 'due_2day'
              ELSE NULL
            END AS reminder_kind
     FROM invoices i
     JOIN patients p ON p.id = i.patient_id
     WHERE i.status IN ('Unpaid', 'Partial')
       AND i.due_date IS NOT NULL
       AND p.phone IS NOT NULL
       AND TRIM(p.phone) <> ''
       AND (
         (i.due_date = $1::date AND i.reminder_due_sent_at IS NULL)
         OR (i.due_date = $2::date AND i.reminder_2day_sent_at IS NULL)
       )
     ORDER BY i.due_date ASC, i.id ASC`,
    [todayStr, twoDaysAheadStr]
  );
  return rows.filter((r) => Number(r.balance_due) > 0 && r.reminder_kind);
}

async function markInvoiceReminderSent(id, kind) {
  if (kind === 'due_today') {
    await query(`UPDATE invoices SET reminder_due_sent_at = NOW() WHERE id = $1`, [id]);
  } else if (kind === 'due_2day') {
    await query(`UPDATE invoices SET reminder_2day_sent_at = NOW() WHERE id = $1`, [id]);
  }
}

async function listWhatsAppLogs({ status = '', templateName = '', q = '', limit = 40, offset = 0 } = {}) {
  const conditions = [];
  const params = [];

  if (status) {
    params.push(status);
    conditions.push(`w.status = $${params.length}`);
  }
  if (templateName) {
    params.push(templateName);
    conditions.push(`w.template_name = $${params.length}`);
  }
  if (q.trim()) {
    params.push(`%${q.trim()}%`);
    const idx = params.length;
    conditions.push(
      `(w.phone ILIKE $${idx} OR COALESCE(w.message_body, '') ILIKE $${idx} OR COALESCE(p.name, '') ILIKE $${idx} OR COALESCE(p.patient_code, '') ILIKE $${idx})`
    );
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const countRes = await query(
    `SELECT COUNT(*)::int AS total FROM whatsapp_logs w LEFT JOIN patients p ON p.id = w.patient_id ${where}`,
    params
  );
  const total = countRes.rows[0].total;

  params.push(limit);
  const limitIdx = params.length;
  params.push(offset);
  const offsetIdx = params.length;

  const { rows } = await query(
    `SELECT w.*, p.name AS patient_name, p.patient_code, u.full_name AS sent_by_name
     FROM whatsapp_logs w
     LEFT JOIN patients p ON p.id = w.patient_id
     LEFT JOIN users u ON u.id = w.sent_by
     ${where}
     ORDER BY w.created_at DESC, w.id DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    params
  );

  return { rows, total };
}

module.exports = {
  formatPakistaniPhone,
  logAudit,
  listAuditLogs,
  findUserForLogin,
  getUserById,
  getUserByPatientId,
  getUserWithSecretById,
  listUsers,
  listDoctors,
  createUser,
  updateUser,
  setUserPassword,
  toggleUserActive,
  touchLastLogin,
  registerPatientWithOtp,
  getPendingOtpStatus,
  verifyPatientOtp,
  resendPatientOtp,
  createWalkInPatientWithAccount,
  createAccountForExistingPatient,
  updatePatientSelfProfile,
  cancelPatientAppointment,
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
  getAppointmentById,
  listPatientAppointments,
  createAppointment,
  updateAppointmentStatus,
  markAppointmentTurnNotified,
  deleteAppointment,
  getAppointmentsNeedingReminder,
  markAppointmentReminderSent,
  getInvoicesNeedingDueReminder,
  markInvoiceReminderSent,
  listWhatsAppLogs,
  listPatientTreatments,
  getTreatmentById,
  createTreatment,
  updateTreatment,
  deleteTreatment,
  listInvoices,
  listPatientInvoices,
  getInvoiceById,
  listPayments,
  listPatientPayments,
  listTreatmentPayments,
  getPaymentById,
  recordPayment,
  deletePayment
};
