const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const { formatMoney, formatDateInput, formatPhone } = require('./formatters');

function getSigningKey() {
  return (
    process.env.INVOICE_SIGNING_SECRET ||
    process.env.SESSION_SECRET ||
    'local-dev-ephemeral-invoice-key'
  );
}

function signInvoiceToken(invoiceId, invoiceNumber) {
  const payload = `${invoiceId}:${invoiceNumber}`;
  return crypto.createHmac('sha256', getSigningKey()).update(payload).digest('hex').slice(0, 32);
}

function verifyInvoiceToken(invoiceId, invoiceNumber, token) {
  if (!token || typeof token !== 'string') return false;
  const expected = signInvoiceToken(invoiceId, invoiceNumber);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(token.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getPublicInvoicePdfUrl(invoice) {
  const baseUrl = (process.env.APP_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (!baseUrl) return null;
  const sig = signInvoiceToken(invoice.id, invoice.invoice_number);
  return `${baseUrl}/public/invoices/${invoice.id}/pdf?token=${sig}`;
}

function generateInvoicePdfBuffer(invoice) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const clinicName = process.env.CLINIC_NAME || 'Smile With Dr. Asha Dental & Skin Clinic';
    const clinicSubtitle = process.env.CLINIC_SUBTITLE || 'Clifton Centre, Office #4, Block 5, Clifton, Karachi';
    const clinicPhone = process.env.CLINIC_PHONE || '+92-300-0000000';

    // Header
    doc.fillColor('#18344d').fontSize(18).font('Helvetica-Bold').text(clinicName);
    doc.fillColor('#596a76').fontSize(10).font('Helvetica').text(`${clinicSubtitle} | ${clinicPhone}`);
    doc.moveDown(1);

    doc.strokeColor('#dce5e9').lineWidth(1).moveTo(48, doc.y).lineTo(547, doc.y).stroke();
    doc.moveDown(0.8);

    // Invoice Meta
    doc.fillColor('#18344d').fontSize(15).font('Helvetica-Bold').text(`INVOICE ${invoice.invoice_number}`);
    doc.fillColor('#263746').fontSize(10).font('Helvetica');
    doc.text(`Status: ${invoice.status}`);
    doc.text(`Issue Date: ${formatDateInput(invoice.issue_date)}`);
    if (invoice.due_date) {
      doc.text(`Due Date: ${formatDateInput(invoice.due_date)}`);
    }
    doc.moveDown(0.8);

    // Patient Details
    doc.fillColor('#18344d').fontSize(11).font('Helvetica-Bold').text('Billed To:');
    doc.fillColor('#263746').fontSize(10).font('Helvetica');
    doc.text(`${invoice.patient_name} (${invoice.patient_code})`);
    if (invoice.patient_phone) doc.text(`Mobile: ${formatPhone(invoice.patient_phone)}`);
    if (invoice.patient_email) doc.text(`Email: ${invoice.patient_email}`);
    if (invoice.patient_address) doc.text(`Address: ${invoice.patient_address}`);
    doc.moveDown(1);

    // Line item table
    const tableTop = doc.y;
    doc.rect(48, tableTop, 499, 24).fill('#edf5f4');
    doc.fillColor('#18344d').font('Helvetica-Bold').fontSize(9.5);
    doc.text('TREATMENT / SERVICE', 56, tableTop + 7, { width: 230 });
    doc.text('AGREED FEE', 290, tableTop + 7, { width: 80, align: 'right' });
    doc.text('DISCOUNT', 375, tableTop + 7, { width: 80, align: 'right' });
    doc.text('NET TOTAL', 460, tableTop + 7, { width: 80, align: 'right' });

    const rowY = tableTop + 32;
    doc.fillColor('#263746').font('Helvetica').fontSize(10);
    doc.text(invoice.treatment_name || 'Clinic Treatment Plan', 56, rowY, { width: 230 });
    doc.text(formatMoney(invoice.subtotal), 290, rowY, { width: 80, align: 'right' });
    doc.text(formatMoney(invoice.discount), 375, rowY, { width: 80, align: 'right' });
    doc.font('Helvetica-Bold').text(formatMoney(invoice.total_amount), 460, rowY, { width: 80, align: 'right' });

    doc.moveDown(2);
    doc.strokeColor('#dce5e9').moveTo(48, doc.y).lineTo(547, doc.y).stroke();
    doc.moveDown(0.8);

    // Totals summary
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#18344d');
    doc.text(`Total Invoice Amount: ${formatMoney(invoice.total_amount)}`, { align: 'right' });
    doc.fillColor('#287d76').text(`Total Paid: ${formatMoney(invoice.paid_amount)}`, { align: 'right' });
    doc.fillColor('#bd8730').text(`Remaining Balance Due: ${formatMoney(invoice.balance_due)}`, { align: 'right' });
    doc.moveDown(1.2);

    // Installment payments
    if (invoice.payments && invoice.payments.length > 0) {
      doc.fillColor('#18344d').font('Helvetica-Bold').fontSize(11).text('Installment Payments Applied');
      doc.moveDown(0.4);
      doc.font('Helvetica').fontSize(9.5).fillColor('#263746');
      for (const p of invoice.payments) {
        doc.text(
          `${p.receipt_number}  |  ${formatDateInput(p.payment_date)}  |  ${p.method}  |  ${formatMoney(p.amount)}`
        );
      }
      doc.moveDown(1);
    }

    doc.fillColor('#7d8b96').font('Helvetica').fontSize(8.5).text(
      `Generated by SmileCare Clinic Management System · ${clinicName}`,
      { align: 'center' }
    );

    doc.end();
  });
}

module.exports = {
  signInvoiceToken,
  verifyInvoiceToken,
  getPublicInvoicePdfUrl,
  generateInvoicePdfBuffer
};
