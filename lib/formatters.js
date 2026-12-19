const { formatPakistaniPhone } = require('./phone');

const CLINIC_TIMEZONE = 'Asia/Karachi';

function formatMoney(value) {
  const num = Number(value || 0);
  return `PKR ${num.toLocaleString('en-PK', { maximumFractionDigits: 0 })}`;
}

function formatDateInput(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: CLINIC_TIMEZONE }).format(value);
  }
  return String(value).slice(0, 10);
}

function formatDateTimePKT(value) {
  if (!value) return '—';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: CLINIC_TIMEZONE,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  }).format(d);
}

function formatTimeShort(value) {
  if (!value) return '';
  return String(value).slice(0, 5);
}

function todayISO() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: CLINIC_TIMEZONE }).format(new Date());
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = {
  CLINIC_TIMEZONE,
  formatMoney,
  formatDateInput,
  formatDateTimePKT,
  formatTimeShort,
  formatPhone: formatPakistaniPhone,
  todayISO,
  asyncHandler
};
