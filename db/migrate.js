require('dotenv').config();
const { applySchema, pool } = require('./pool');

async function main() {
  try {
    console.log('Applying SmileCare PostgreSQL schema...');
    await applySchema();
    console.log('PostgreSQL schema applied successfully.');
  } catch (err) {
    console.error('Failed to apply schema:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
