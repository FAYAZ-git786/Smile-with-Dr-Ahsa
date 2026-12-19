/**
 * Normalize Pakistani CNIC to xxxxx-xxxxxxx-x.
 * Returns null if empty/whitespace, or throws Error if non-empty and invalid.
 */
function normalizeCNIC(raw) {
  const input = String(raw || '').trim();
  if (!input) return null;

  const digits = input.replace(/[\s-]/g, '');
  if (!/^\d{13}$/.test(digits)) {
    throw new Error('Invalid CNIC format. Enter 13 digits (e.g. 42301-1234567-1).');
  }
  return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
}

module.exports = {
  normalizeCNIC
};
