const { query } = require('../db/pool');

const GRAPH_API_VERSION = process.env.WHATSAPP_API_VERSION || 'v21.0';

function isWhatsAppConfigured() {
  return Boolean(
    (process.env.WHATSAPP_ACCESS_TOKEN || '').trim() &&
    (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim()
  );
}

/**
 * Reusable WhatsApp sender with safe error handling & DB message logging.
 * Never throws/crashes the request if Meta Cloud API is unconfigured or fails.
 */
async function sendWhatsAppText({ patientId = null, phone, templateName, bodyText, templateComponents = null }) {
  const to = String(phone || '').trim();
  if (!to) {
    return { ok: false, status: 'failed', error: 'Missing recipient mobile number.' };
  }

  let status = 'failed';
  let providerMessageId = null;
  let errorMessage = null;

  if (!isWhatsAppConfigured()) {
    status = 'queued_unconfigured';
    errorMessage = 'WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID not configured yet.';
    console.warn(`[WhatsApp][${templateName}] To ${to}: ${errorMessage}`);
  } else {
    try {
      const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID.trim();
      const token = process.env.WHATSAPP_ACCESS_TOKEN.trim();
      const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`;

      const useTemplate = Boolean(templateComponents && process.env.WHATSAPP_USE_TEMPLATES === 'true');
      const payload = useTemplate
        ? {
            messaging_product: 'whatsapp',
            to,
            type: 'template',
            template: {
              name: templateName,
              language: { code: 'en' },
              components: templateComponents
            }
          }
        : {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to,
            type: 'text',
            text: { preview_url: false, body: bodyText }
          };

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
        status = 'failed';
        errorMessage = data?.error?.message || `HTTP ${resp.status}`;
      } else {
        status = 'sent';
        providerMessageId = data?.messages?.[0]?.id || null;
      }
    } catch (err) {
      status = 'failed';
      errorMessage = err.message || 'Network error calling WhatsApp Cloud API';
    }
  }

  try {
    await query(
      `INSERT INTO whatsapp_logs (patient_id, phone, template_name, message_body, status, provider_message_id, error_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [patientId, to, templateName, bodyText, status, providerMessageId, errorMessage]
    );
  } catch (logErr) {
    console.error('Failed to record WhatsApp log:', logErr.message);
  }

  return { ok: status === 'sent', status, providerMessageId, error: errorMessage };
}

async function sendPatientOtpWhatsApp({ patientId, phone, otpCode, patientName }) {
  const clinicName = process.env.CLINIC_NAME || 'Smile With Dr. Asha Dental & Skin Clinic';
  const bodyText = `Dear ${patientName}, your verification code for ${clinicName} is ${otpCode}. It expires in 5 minutes. Do not share this code with anyone.`;
  return sendWhatsAppText({
    patientId,
    phone,
    templateName: process.env.WHATSAPP_OTP_TEMPLATE || 'smilecare_otp',
    bodyText,
    templateComponents: [
      {
        type: 'body',
        parameters: [{ type: 'text', text: otpCode }]
      }
    ]
  });
}

async function sendWalkInCredentialsWhatsApp({ patientId, phone, patientName, tempPassword }) {
  const clinicName = process.env.CLINIC_NAME || 'Smile With Dr. Asha Dental & Skin Clinic';
  const bodyText = `Welcome to ${clinicName}, ${patientName}. Your patient portal account is active. Login with your mobile (${phone}) and temporary password: ${tempPassword}. Please change your password on first login.`;
  return sendWhatsAppText({
    patientId,
    phone,
    templateName: process.env.WHATSAPP_WELCOME_TEMPLATE || 'smilecare_walkin_credentials',
    bodyText,
    templateComponents: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: patientName },
          { type: 'text', text: phone },
          { type: 'text', text: tempPassword }
        ]
      }
    ]
  });
}

module.exports = {
  isWhatsAppConfigured,
  sendWhatsAppText,
  sendPatientOtpWhatsApp,
  sendWalkInCredentialsWhatsApp
};
