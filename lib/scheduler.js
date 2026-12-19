const cron = require('node-cron');
const repo = require('../db/repository');
const { CLINIC_TIMEZONE, todayISO } = require('./formatters');
const {
  sendAppointmentReminderWhatsApp,
  sendInstallmentDueReminderWhatsApp
} = require('./whatsapp');

function addDaysToISODate(baseIsoDate, days) {
  const [y, m, d] = baseIsoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

let activeTask = null;

async function runDailyReminders() {
  const today = todayISO();
  const tomorrow = addDaysToISODate(today, 1);
  const twoDaysAhead = addDaysToISODate(today, 2);

  const summary = {
    today,
    tomorrow,
    twoDaysAhead,
    appointmentRemindersAttempted: 0,
    appointmentRemindersSent: 0,
    installmentRemindersAttempted: 0,
    installmentRemindersSent: 0
  };

  try {
    const appts = await repo.getAppointmentsNeedingReminder(tomorrow);
    for (const appt of appts) {
      summary.appointmentRemindersAttempted += 1;
      const patient = {
        id: appt.p_id || appt.patient_id,
        name: appt.patient_name,
        phone: appt.patient_phone,
        patient_code: appt.patient_code
      };
      const res = await sendAppointmentReminderWhatsApp({ appointment: appt, patient });
      await repo.markAppointmentReminderSent(appt.id);
      if (res.ok) summary.appointmentRemindersSent += 1;
    }
  } catch (err) {
    console.error('Appointment reminder job error:', err.message);
  }

  try {
    const invoices = await repo.getInvoicesNeedingDueReminder(today, twoDaysAhead);
    for (const inv of invoices) {
      summary.installmentRemindersAttempted += 1;
      const patient = {
        id: inv.patient_id,
        name: inv.patient_name,
        phone: inv.patient_phone,
        patient_code: inv.patient_code
      };
      const dueLabel = inv.reminder_kind === 'due_today' ? 'today' : 'in 2 days';
      const res = await sendInstallmentDueReminderWhatsApp({ invoice: inv, patient, dueLabel });
      await repo.markInvoiceReminderSent(inv.id, inv.reminder_kind);
      if (res.ok) summary.installmentRemindersSent += 1;
    }
  } catch (err) {
    console.error('Installment reminder job error:', err.message);
  }

  return summary;
}

function startReminderScheduler() {
  if (activeTask) return activeTask;
  const cronExpr = (process.env.REMINDER_CRON || '0 9 * * *').trim();

  if (!cron.validate(cronExpr)) {
    console.warn(`Invalid REMINDER_CRON expression "${cronExpr}". Falling back to "0 9 * * *".`);
  }

  const expr = cron.validate(cronExpr) ? cronExpr : '0 9 * * *';
  activeTask = cron.schedule(
    expr,
    () => {
      runDailyReminders()
        .then((res) => console.log('[Scheduler] Daily reminders completed:', JSON.stringify(res)))
        .catch((err) => console.error('[Scheduler] Unhandled reminder error:', err.message));
    },
    { timezone: CLINIC_TIMEZONE }
  );

  console.log(`Reminder scheduler active (${expr}, timezone: ${CLINIC_TIMEZONE}).`);
  return activeTask;
}

function stopReminderScheduler() {
  if (activeTask) {
    activeTask.stop();
    activeTask = null;
  }
}

module.exports = {
  addDaysToISODate,
  runDailyReminders,
  startReminderScheduler,
  stopReminderScheduler
};
