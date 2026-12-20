const { query } = require('../db/pool');
const { formatMoney, formatDateInput, formatTimeShort } = require('./formatters');
const { getPublicInvoicePdfUrl } = require('./pdf');

const GRAPH_API_VERSION = process.env.WHATSAPP_API_VERSION || 'v21.0';

function getClinicInfo() {
  return {
    name: process.env.CLINIC_NAME || 'Smile With Dr. Asha Dental & Skin Clinic',
    address: process.env.CLINIC_SUBTITLE || 'Clifton Centre, Office #4, Block 5, Clifton, Karachi',
    phone: process.env.CLINIC_PHONE || '+92-337-2428388'
  };
}

function getWhatsAppMode() {
  const mode = (process.env.WHATSAPP_MODE || 'web_free').trim().toLowerCase();
  return mode === 'cloud_api' ? 'cloud_api' : 'web_free';
}

function isWhatsAppConfigured() {
  return Boolean(
    getWhatsAppMode() === 'cloud_api' &&
    (process.env.WHATSAPP_ACCESS_TOKEN || '').trim() &&
    (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim()
  );
}

function normalizeWhatsAppDigits(phone) {
  let digits = String(phone || '').replace(/[^\d]/g, '');
  if (!digits || digits === 'MISSING') return '';
  if (digits.startsWith('0092')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('03') && digits.length === 11) {
    digits = `92${digits.slice(1)}`;
  } else if (digits.startsWith('0')) {
    digits = `92${digits.slice(1)}`;
  }
  return digits;
}

/**
 * Build a 100% free 1-click WhatsApp Web / App URL (https://wa.me/923xxxxxxxxx?text=...).
 */
function buildWhatsAppWebUrl(phone, bodyText) {
  const digits = normalizeWhatsAppDigits(phone);
  if (!digits) return null;
  const text = encodeURIComponent(String(bodyText || '').trim());
  return `https://wa.me/${digits}?text=${text}`;
}

/**
 * Build a direct WhatsApp Web browser URL (https://web.whatsapp.com/send?phone=...).
 * Useful on desktop reception PCs where wa.me would open a personal WhatsApp Desktop app.
 */
function buildWhatsAppBrowserUrl(phone, bodyText) {
  const digits = normalizeWhatsAppDigits(phone);
  if (!digits) return null;
  const text = encodeURIComponent(String(bodyText || '').trim());
  return `https://web.whatsapp.com/send?phone=${digits}&text=${text}`;
}

async function dispatchToMetaApi({
  phone,
  templateName,
  bodyText,
  templateComponents = null,
  documentUrl = null,
  documentFilename = null
}) {
  if (getWhatsAppMode() !== 'cloud_api') {
    return {
      ok: true,
      status: 'ready_wa_web',
      providerMessageId: null,
      errorMessage: null
    };
  }

  if (!isWhatsAppConfigured()) {
    return {
      ok: false,
      status: 'queued_unconfigured',
      providerMessageId: null,
      errorMessage: 'WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID not configured yet.'
    };
  }

  try {
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID.trim();
    const token = process.env.WHATSAPP_ACCESS_TOKEN.trim();
    const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`;

    const useTemplate = Boolean(templateComponents && process.env.WHATSAPP_USE_TEMPLATES === 'true');
    let payload;

    if (useTemplate) {
      const components = Array.isArray(templateComponents) ? [...templateComponents] : [];
      if (documentUrl) {
        const hasHeader = components.some((c) => c.type === 'header');
        if (!hasHeader) {
          components.unshift({
            type: 'header',
            parameters: [
              {
                type: 'document',
                document: {
                  link: documentUrl,
                  filename: documentFilename || 'document.pdf'
                }
              }
            ]
          });
        }
      }

      payload = {
        messaging_product: 'whatsapp',
        to: phone,
        type: 'template',
        template: {
          name: templateName,
          language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'en' },
          components
        }
      };
    } else if (documentUrl) {
      payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: phone,
        type: 'document',
        document: {
          link: documentUrl,
          filename: documentFilename || 'invoice.pdf',
          caption: bodyText
        }
      };
    } else {
      payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: phone,
        type: 'text',
        text: { preview_url: false, body: bodyText }
      };
    }

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return {
        ok: false,
        status: 'failed',
        providerMessageId: null,
        errorMessage: data?.error?.message || `HTTP ${resp.status}`
      };
    }

    return {
      ok: true,
      status: 'sent',
      providerMessageId: data?.messages?.[0]?.id || null,
      errorMessage: null
    };
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      providerMessageId: null,
      errorMessage: err.message || 'Network error calling Meta WhatsApp Cloud API'
    };
  }
}

/**
 * Reusable WhatsApp service:
 * - In default `web_free` mode: logs message as `ready_wa_web` and returns a free `waUrl` (`https://wa.me/...`).
 * - In `cloud_api` mode: sends via Meta WhatsApp Cloud API and logs result.
 */
async function sendWhatsAppMessage({
  patientId = null,
  appointmentId = null,
  invoiceId = null,
  paymentId = null,
  phone,
  templateName,
  bodyText,
  templateComponents = null,
  documentUrl = null,
  documentFilename = null,
  sentBy = null
}) {
  const to = String(phone || '').trim();
  const waUrl = buildWhatsAppWebUrl(to, bodyText);
  const waBrowserUrl = buildWhatsAppBrowserUrl(to, bodyText);

  if (!to) {
    try {
      await query(
        `INSERT INTO whatsapp_logs
           (patient_id, appointment_id, invoice_id, payment_id, phone, template_name, message_body, status, error_message, last_attempt_at, sent_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'failed', 'Missing recipient mobile number.', NOW(), $8)`,
        [patientId, appointmentId, invoiceId, paymentId, 'MISSING', templateName, bodyText, sentBy]
      );
    } catch (logErr) {
      console.error('WhatsApp log error:', logErr.message);
    }
    return { ok: false, status: 'failed', waUrl: null, waBrowserUrl: null, error: 'Missing recipient mobile number.' };
  }

  const result = await dispatchToMetaApi({
    phone: to,
    templateName,
    bodyText,
    templateComponents,
    documentUrl,
    documentFilename
  });

  if (!result.ok) {
    console.warn(`[WhatsApp][${templateName}] To ${to}: ${result.errorMessage}`);
  }

  let logId = null;
  try {
    const ins = await query(
      `INSERT INTO whatsapp_logs
         (patient_id, appointment_id, invoice_id, payment_id, phone, template_name, message_body,
          template_components, document_url, document_filename, status, provider_message_id, error_message,
          retry_count, last_attempt_at, sent_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, 0, NOW(), $14)
       RETURNING id`,
      [
        patientId,
        appointmentId,
        invoiceId,
        paymentId,
        to,
        templateName,
        bodyText,
        templateComponents ? JSON.stringify(templateComponents) : null,
        documentUrl,
        documentFilename,
        result.status,
        result.providerMessageId,
        result.errorMessage,
        sentBy
      ]
    );
    logId = ins.rows[0]?.id || null;
  } catch (logErr) {
    console.error('Failed to record WhatsApp log:', logErr.message);
  }

  return {
    ok: result.ok,
    mode: getWhatsAppMode(),
    logId,
    waUrl,
    waBrowserUrl,
    bodyText,
    status: result.status,
    providerMessageId: result.providerMessageId,
    error: result.errorMessage
  };
}

async function markWhatsAppLogSentViaWeb(logId, userId = null) {
  const { rows } = await query(
    `UPDATE whatsapp_logs
     SET status = 'sent_wa_web',
         last_attempt_at = NOW(),
         sent_by = COALESCE($2, sent_by)
     WHERE id = $1
     RETURNING *`,
    [logId, userId]
  );
  return rows[0] || null;
}

async function retryWhatsAppLog(logId, retriedByUserId = null) {
  const { rows } = await query(`SELECT * FROM whatsapp_logs WHERE id = $1`, [logId]);
  const log = rows[0];
  if (!log) return { ok: false, error: 'WhatsApp log entry not found.' };

  if (!log.phone || log.phone === 'MISSING') {
    return { ok: false, error: 'Cannot send message with missing recipient phone number.' };
  }

  const waUrl = buildWhatsAppWebUrl(log.phone, log.message_body);
  const waBrowserUrl = buildWhatsAppBrowserUrl(log.phone, log.message_body);

  if (getWhatsAppMode() !== 'cloud_api') {
    await markWhatsAppLogSentViaWeb(logId, retriedByUserId);
    return { ok: true, mode: 'web_free', status: 'sent_wa_web', waUrl, waBrowserUrl };
  }

  const result = await dispatchToMetaApi({
    phone: log.phone,
    templateName: log.template_name,
    bodyText: log.message_body,
    templateComponents: log.template_components,
    documentUrl: log.document_url,
    documentFilename: log.document_filename
  });

  await query(
    `UPDATE whatsapp_logs
     SET status = $1,
         provider_message_id = COALESCE($2, provider_message_id),
         error_message = $3,
         retry_count = retry_count + 1,
         last_attempt_at = NOW(),
         sent_by = COALESCE($4, sent_by)
     WHERE id = $5`,
    [result.status, result.providerMessageId, result.errorMessage, retriedByUserId, logId]
  );

  return {
    ok: result.ok,
    mode: 'cloud_api',
    status: result.status,
    waUrl,
    waBrowserUrl,
    error: result.errorMessage
  };
}

// ---------------- Message Builders (Reused across Web UI + Logs) ----------------

function buildAppointmentConfirmationText({ appointment, patient }) {
  const clinic = getClinicInfo();
  const dateStr = formatDateInput(appointment.appointment_date);
  const timeStr = formatTimeShort(appointment.appointment_time);
  const tokenNo = String(appointment.token_number || '-');
  const doctorName = appointment.doctor_name || 'Dr. Asha';

  return (
    `Dear ${patient.name}, your appointment at ${clinic.name} is confirmed for ${dateStr} at ${timeStr} with ${doctorName}. ` +
    `Token No: ${tokenNo}. Clinic address: ${clinic.address}.`
  );
}

function buildTurnAlertText({ appointment, patient }) {
  const tokenNo = String(appointment.token_number || '-');
  return (
    `Dear ${patient.name}, your turn at Smile With Dr. Asha Dental & Skin Clinic is coming up soon (Token No: ${tokenNo}). ` +
    `If you are at home, please leave now and reach the clinic as soon as possible. Thank you.`
  );
}

function buildInvoiceBillText({ invoice, patient }) {
  const clinic = getClinicInfo();
  const totalStr = formatMoney(invoice.total_amount);
  const paidStr = formatMoney(invoice.paid_amount || 0);
  const balanceStr = formatMoney(invoice.balance_due !== undefined ? invoice.balance_due : invoice.total_amount);
  const pdfUrl = getPublicInvoicePdfUrl(invoice);

  return (
    `Dear ${patient.name}, invoice ${invoice.invoice_number} has been generated at ${clinic.name}. ` +
    `Total: ${totalStr}, Paid: ${paidStr}, Balance Due: ${balanceStr}.` +
    (pdfUrl ? ` Download Invoice PDF: ${pdfUrl}` : '')
  );
}

function buildPaymentReceiptText({ payment, patient, remainingBalance }) {
  const clinic = getClinicInfo();
  const amountStr = formatMoney(payment.amount);
  const balanceStr = formatMoney(remainingBalance);

  return (
    `Dear ${patient.name}, thank you for your payment of ${amountStr} via ${payment.method} at ${clinic.name} ` +
    `(Receipt: ${payment.receipt_number}). Remaining balance: ${balanceStr}.`
  );
}

function buildAppointmentReminderText({ appointment, patient }) {
  const clinic = getClinicInfo();
  const dateStr = formatDateInput(appointment.appointment_date);
  const timeStr = formatTimeShort(appointment.appointment_time);
  const tokenNo = String(appointment.token_number || '-');
  const doctorName = appointment.doctor_name || 'Dr. Asha';

  return (
    `Dear ${patient.name}, reminder: you have an appointment tomorrow (${dateStr}) at ${timeStr} with ${doctorName} ` +
    `at ${clinic.name} (Token No: ${tokenNo}). Address: ${clinic.address}.`
  );
}

// ---------------- 7 Templates Senders ----------------

async function sendPatientOtpWhatsApp({ patientId, phone, otpCode, patientName }) {
  const clinic = getClinicInfo();
  const bodyText = `Dear ${patientName}, your verification code for ${clinic.name} is ${otpCode}. It expires in 5 minutes. Do not share this code with anyone.`;
  return sendWhatsAppMessage({
    patientId,
    phone,
    templateName: process.env.WHATSAPP_OTP_TEMPLATE || 'smilecare_otp',
    bodyText,
    templateComponents: [
      {
        type: 'body',
        parameters: [{ type: 'text', text: String(otpCode) }]
      }
    ]
  });
}

async function sendWalkInCredentialsWhatsApp({ patientId, phone, patientName, tempPassword, sentBy = null }) {
  const clinic = getClinicInfo();
  const bodyText = `Welcome to ${clinic.name}, ${patientName}. Your patient portal account is active. Login with your mobile (${phone}) and temporary password: ${tempPassword}. Please change your password on first login.`;
  return sendWhatsAppMessage({
    patientId,
    phone,
    templateName: process.env.WHATSAPP_WELCOME_TEMPLATE || 'smilecare_walkin_credentials',
    bodyText,
    templateComponents: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: String(patientName) },
          { type: 'text', text: String(phone) },
          { type: 'text', text: String(tempPassword) }
        ]
      }
    ],
    sentBy
  });
}

async function sendAppointmentConfirmationWhatsApp({ appointment, patient, sentBy = null }) {
  const clinic = getClinicInfo();
  const dateStr = formatDateInput(appointment.appointment_date);
  const timeStr = formatTimeShort(appointment.appointment_time);
  const tokenNo = String(appointment.token_number || '-');
  const doctorName = appointment.doctor_name || 'Dr. Asha';
  const bodyText = buildAppointmentConfirmationText({ appointment, patient });

  return sendWhatsAppMessage({
    patientId: patient.id,
    appointmentId: appointment.id,
    phone: patient.phone,
    templateName: process.env.WHATSAPP_APPT_CONFIRM_TEMPLATE || 'smilecare_appointment_confirmation',
    bodyText,
    templateComponents: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: String(patient.name) },
          { type: 'text', text: dateStr },
          { type: 'text', text: timeStr },
          { type: 'text', text: doctorName },
          { type: 'text', text: tokenNo },
          { type: 'text', text: clinic.address }
        ]
      }
    ],
    sentBy
  });
}

async function sendTurnAlertWhatsApp({ appointment, patient, sentBy = null }) {
  const tokenNo = String(appointment.token_number || '-');
  const bodyText = buildTurnAlertText({ appointment, patient });

  return sendWhatsAppMessage({
    patientId: patient.id,
    appointmentId: appointment.id,
    phone: patient.phone,
    templateName: process.env.WHATSAPP_TURN_ALERT_TEMPLATE || 'smilecare_turn_alert',
    bodyText,
    templateComponents: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: String(patient.name) },
          { type: 'text', text: tokenNo }
        ]
      }
    ],
    sentBy
  });
}

async function sendInvoiceBillWhatsApp({ invoice, patient, sentBy = null }) {
  const totalStr = formatMoney(invoice.total_amount);
  const paidStr = formatMoney(invoice.paid_amount || 0);
  const balanceStr = formatMoney(invoice.balance_due !== undefined ? invoice.balance_due : invoice.total_amount);
  const pdfUrl = getPublicInvoicePdfUrl(invoice);
  const bodyText = buildInvoiceBillText({ invoice, patient });

  return sendWhatsAppMessage({
    patientId: patient.id,
    invoiceId: invoice.id,
    phone: patient.phone,
    templateName: process.env.WHATSAPP_INVOICE_TEMPLATE || 'smilecare_invoice_bill',
    bodyText,
    documentUrl: pdfUrl,
    documentFilename: `${invoice.invoice_number}.pdf`,
    templateComponents: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: String(patient.name) },
          { type: 'text', text: String(invoice.invoice_number) },
          { type: 'text', text: totalStr },
          { type: 'text', text: paidStr },
          { type: 'text', text: balanceStr }
        ]
      }
    ],
    sentBy
  });
}

async function sendPaymentReceiptWhatsApp({ payment, patient, remainingBalance, sentBy = null }) {
  const amountStr = formatMoney(payment.amount);
  const balanceStr = formatMoney(remainingBalance);
  const bodyText = buildPaymentReceiptText({ payment, patient, remainingBalance });

  return sendWhatsAppMessage({
    patientId: patient.id,
    invoiceId: payment.invoice_id || null,
    paymentId: payment.id,
    phone: patient.phone,
    templateName: process.env.WHATSAPP_RECEIPT_TEMPLATE || 'smilecare_payment_receipt',
    bodyText,
    templateComponents: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: String(patient.name) },
          { type: 'text', text: amountStr },
          { type: 'text', text: String(payment.method) },
          { type: 'text', text: balanceStr }
        ]
      }
    ],
    sentBy
  });
}

async function sendInstallmentDueReminderWhatsApp({ invoice, patient, dueLabel }) {
  const clinic = getClinicInfo();
  const dueDateStr = formatDateInput(invoice.due_date);
  const balanceStr = formatMoney(invoice.balance_due);

  const bodyText =
    `Dear ${patient.name}, this is a reminder from ${clinic.name} that your installment payment of ${balanceStr} ` +
    `for invoice ${invoice.invoice_number} is due ${dueLabel} (${dueDateStr}). Thank you.`;

  return sendWhatsAppMessage({
    patientId: patient.id,
    invoiceId: invoice.id,
    phone: patient.phone,
    templateName: process.env.WHATSAPP_INSTALLMENT_REMINDER_TEMPLATE || 'smilecare_installment_due_reminder',
    bodyText,
    templateComponents: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: String(patient.name) },
          { type: 'text', text: String(invoice.invoice_number) },
          { type: 'text', text: balanceStr },
          { type: 'text', text: dueDateStr }
        ]
      }
    ]
  });
}

async function sendAppointmentReminderWhatsApp({ appointment, patient }) {
  const dateStr = formatDateInput(appointment.appointment_date);
  const timeStr = formatTimeShort(appointment.appointment_time);
  const tokenNo = String(appointment.token_number || '-');
  const doctorName = appointment.doctor_name || 'Dr. Asha';
  const bodyText = buildAppointmentReminderText({ appointment, patient });

  return sendWhatsAppMessage({
    patientId: patient.id,
    appointmentId: appointment.id,
    phone: patient.phone,
    templateName: process.env.WHATSAPP_APPT_REMINDER_TEMPLATE || 'smilecare_appointment_reminder',
    bodyText,
    templateComponents: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: String(patient.name) },
          { type: 'text', text: dateStr },
          { type: 'text', text: timeStr },
          { type: 'text', text: doctorName },
          { type: 'text', text: tokenNo }
        ]
      }
    ]
  });
}

module.exports = {
  getWhatsAppMode,
  isWhatsAppConfigured,
  normalizeWhatsAppDigits,
  buildWhatsAppWebUrl,
  buildWhatsAppBrowserUrl,
  buildAppointmentConfirmationText,
  buildTurnAlertText,
  buildInvoiceBillText,
  buildPaymentReceiptText,
  buildAppointmentReminderText,
  sendWhatsAppMessage,
  markWhatsAppLogSentViaWeb,
  retryWhatsAppLog,
  sendPatientOtpWhatsApp,
  sendWalkInCredentialsWhatsApp,
  sendAppointmentConfirmationWhatsApp,
  sendTurnAlertWhatsApp,
  sendInvoiceBillWhatsApp,
  sendPaymentReceiptWhatsApp,
  sendInstallmentDueReminderWhatsApp,
  sendAppointmentReminderWhatsApp
};
