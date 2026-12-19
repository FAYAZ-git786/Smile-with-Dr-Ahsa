/**
 * Normalize Pakistani mobile numbers to 923xxxxxxxxx.
 * Accepts formats such as:
 *   03001234567, 0300-1234567, +92 300 1234567, 923001234567, 00923001234567
 * Returns normalized string "923xxxxxxxxx", null if empty/whitespace,
 * or throws Error if non-empty and invalid.
 */
function normalizePakistaniPhone(raw, { required = false } = {}) {
  const input = String(raw || '').trim();
  if (!input) {
    if (required) {
      throw new Error('Mobile number is required (Pakistani format: 03xx-xxxxxxx or +923xxxxxxxxx).');
    }
    return null;
  }

  let digits = input.replace(/[\s\-().+]/g, '');
  if (digits.startsWith('0092')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('03') && digits.length === 11) {
    digits = `92${digits.slice(1)}`;
  }

  if (!/^923\d{9}$/.test(digits)) {
    throw new Error('Invalid Pakistani mobile number. Use 03xx-xxxxxxx or +923xxxxxxxxx format.');
  }

  return digits;
}

function formatPakistaniPhone(normalized) {
  if (!normalized) return '';
  const digits = String(normalized).trim();
  if (/^923\d{9}$/.test(digits)) {
    return `+${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5)}`;
  }
  return digits;
}

module.exports = {
  normalizePakistaniPhone,
  formatPakistaniPhone
};
