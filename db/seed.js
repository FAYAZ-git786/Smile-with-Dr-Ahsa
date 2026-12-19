require('dotenv').config();
const { applySchema, query, pool } = require('./pool');

const CLINIC_SERVICES = [
  {
    code: 'SRV-DEN-001',
    name: 'Dental Consultation',
    category: 'Consultation',
    default_fee: 2000,
    duration_minutes: 20,
    description: 'Initial dental examination and treatment plan assessment.'
  },
  {
    code: 'SRV-DEN-002',
    name: 'Braces (Orthodontic Plan)',
    category: 'Dental',
    default_fee: 150000,
    duration_minutes: 60,
    description: 'Complete orthodontic alignment plan with installment billing.'
  },
  {
    code: 'SRV-DEN-003',
    name: 'Teeth Whitening',
    category: 'Dental',
    default_fee: 25000,
    duration_minutes: 45,
    description: 'In-clinic cosmetic teeth whitening session.'
  },
  {
    code: 'SRV-DEN-004',
    name: 'Scaling & Polishing',
    category: 'Dental',
    default_fee: 8000,
    duration_minutes: 30,
    description: 'Ultrasonic scaling and stain polishing.'
  },
  {
    code: 'SRV-DEN-005',
    name: 'Root Canal Therapy',
    category: 'Dental',
    default_fee: 22000,
    duration_minutes: 60,
    description: 'Endodontic root canal procedure per tooth.'
  },
  {
    code: 'SRV-SKN-001',
    name: 'Skin Consultation',
    category: 'Consultation',
    default_fee: 2500,
    duration_minutes: 20,
    description: 'Dermatological assessment and skincare regimen planning.'
  },
  {
    code: 'SRV-SKN-002',
    name: 'Hydra Treatment',
    category: 'Skin',
    default_fee: 15000,
    duration_minutes: 45,
    description: 'Deep cleansing, exfoliation, hydration and rejuvenation session.'
  },
  {
    code: 'SRV-SKN-003',
    name: 'Chemical Peel',
    category: 'Skin',
    default_fee: 12000,
    duration_minutes: 30,
    description: 'Targeted clinical skin resurfacing treatment.'
  }
];

async function main() {
  try {
    await applySchema();
    for (const service of CLINIC_SERVICES) {
      await query(
        `INSERT INTO treatment_catalog (code, name, category, default_fee, duration_minutes, description)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (code) DO UPDATE SET
           name = EXCLUDED.name,
           category = EXCLUDED.category,
           default_fee = EXCLUDED.default_fee,
           duration_minutes = EXCLUDED.duration_minutes,
           description = EXCLUDED.description`,
        [
          service.code,
          service.name,
          service.category,
          service.default_fee,
          service.duration_minutes,
          service.description
        ]
      );
    }
    console.log(`Seeded ${CLINIC_SERVICES.length} clinic treatment catalog services.`);
  } catch (err) {
    console.error('Failed to seed clinic treatment catalog:', err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
