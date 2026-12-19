function formatMoney(value) {
  const num = Number(value || 0);
  return `PKR ${num.toLocaleString('en-PK', { maximumFractionDigits: 0 })}`;
}

function formatDateInput(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

function formatTimeShort(value) {
  if (!value) return '';
  return String(value).slice(0, 5);
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = {
  formatMoney,
  formatDateInput,
  formatTimeShort,
  todayISO,
  asyncHandler
};
