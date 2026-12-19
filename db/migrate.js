require('dotenv').config();
const { applySchema, query, pool } = require('./pool');
const { normalizePakistaniPhone } = require('../lib/phone');

async function normalizeExistingPhones() {
  const { rows } = await query(`SELECT id, phone FROM patients WHERE phone IS NOT NULL AND TRIM(phone) <> ''`);
  let updated = 0;
  for (const row of rows) {
    try {
      const normalized = normalizePakistaniPhone(row.phone);
      if (normalized && normalized !== row.phone) {
        await query(`UPDATE patients SET phone = $1 WHERE id = $2`, [normalized, row.id]);
        updated += 1;
      }
    } catch {
      // Preserve legacy non-Pakistani/unformatted values without breaking migration
    }
  }
  if (updated > 0) {
    console.log(`Normalized ${updated} existing patient phone number(s) to 923xxxxxxxxx.`);
  }
}

async function backfillAppointmentTokens() {
  const { rowCount } = await query(`
    WITH numbered AS (
      SELECT id,
             ROW_NUMBER() OVER (
               PARTITION BY appointment_date
               ORDER BY appointment_time ASC, id ASC
             ) AS seq_token
      FROM appointments
      WHERE token_number IS NULL
    )
    UPDATE appointments a
    SET token_number = numbered.seq_token
    FROM numbered
    WHERE a.id = numbered.id
  `);
  if (rowCount > 0) {
    console.log(`Backfilled daily token numbers for ${rowCount} existing appointment(s).`);
  }
}

async function main() {
  try {
    console.log('Applying SmileCare PostgreSQL schema...');
    await applySchema();
    await normalizeExistingPhones();
    await backfillAppointmentTokens();
    console.log('PostgreSQL schema applied successfully.');
  } catch (err) {
    console.error('Failed to apply schema:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
