import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from './pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function runMigrations() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = await fs.readFile(schemaPath, 'utf8');
  const statements = sql
    .split(/;\s*\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const conn = await pool.getConnection();
  try {
    for (const stmt of statements) {
      await conn.query(stmt);
    }

    const dbName = process.env.DB_NAME || 'hew_bsc_provider';
    const columnChecks = [
      ['hris_objectives', 'external_target_id', 'ADD COLUMN external_target_id INT NULL UNIQUE AFTER id'],
      ['hris_objectives', 'parent_target_id', 'ADD COLUMN parent_target_id INT NULL AFTER external_target_id'],
      ['hris_objectives', 'metric_name', 'ADD COLUMN metric_name VARCHAR(500) NULL AFTER kpi_name'],
      ['hris_objectives', 'scope_type', "ADD COLUMN scope_type VARCHAR(30) NOT NULL DEFAULT 'DEPARTMENT' AFTER perspective"],
      ['hris_objectives', 'bsc_category', "ADD COLUMN bsc_category VARCHAR(30) NOT NULL DEFAULT 'COA_OBJECTIVE' AFTER scope_type"],
      ['hris_objectives', 'section_name', 'ADD COLUMN section_name VARCHAR(120) NULL AFTER bsc_category'],
      ['hris_objectives', 'frequency', 'ADD COLUMN frequency VARCHAR(30) NULL AFTER section_name'],
      ['hris_objectives', 'owner_name', 'ADD COLUMN owner_name VARCHAR(150) NULL AFTER frequency'],
      ['hris_objectives', 'owner_job_name', 'ADD COLUMN owner_job_name VARCHAR(100) NULL AFTER owner_name'],
      ['hris_action_plans', 'external_action_plan_id', 'ADD COLUMN external_action_plan_id INT NULL UNIQUE AFTER id'],
      ['hris_action_plans', 'action_category', 'ADD COLUMN action_category VARCHAR(40) NULL AFTER owner_dept'],
      ['hris_objectives', 'coa_codes_json', 'ADD COLUMN coa_codes_json JSON NULL AFTER coa_bridge_note'],
      ['hris_objectives', 'formula_text', 'ADD COLUMN formula_text VARCHAR(500) NULL AFTER coa_codes_json'],
      ['hris_objectives', 'scoring_rules_json', 'ADD COLUMN scoring_rules_json JSON NULL AFTER formula_text'],
      ['hris_objectives', 'key_initiative', 'ADD COLUMN key_initiative TEXT NULL AFTER scoring_rules_json'],
      ['hris_objectives', 'record_note', 'ADD COLUMN record_note VARCHAR(255) NULL AFTER key_initiative'],
      ['hris_objectives', 'default_target', 'ADD COLUMN default_target DECIMAL(18,2) NOT NULL DEFAULT 0.00 AFTER record_note'],
    ];

    for (const [table, column, alterClause] of columnChecks) {
      const [[exists]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [dbName, table, column],
      );
      if (Number(exists.cnt) === 0) {
        await conn.query(`ALTER TABLE \`${table}\` ${alterClause}`);
      }
    }

    await conn.query(`ALTER TABLE hris_objectives MODIFY COLUMN kpi_name VARCHAR(500) NOT NULL, MODIFY COLUMN unit VARCHAR(40) NOT NULL DEFAULT '%', MODIFY COLUMN weight_pct DECIMAL(6,2) NOT NULL DEFAULT 0.00`);
    await conn.query(`ALTER TABLE hris_objective_realizations MODIFY COLUMN target DECIMAL(18,2) NOT NULL DEFAULT 0.00, MODIFY COLUMN actual DECIMAL(18,2) NOT NULL DEFAULT 0.00, MODIFY COLUMN target_min DECIMAL(18,2) NULL, MODIFY COLUMN target_max DECIMAL(18,2) NULL, MODIFY COLUMN achievement_pct DECIMAL(8,2) NOT NULL DEFAULT 0.00`);
    await conn.query(`ALTER TABLE hris_action_plans MODIFY COLUMN title VARCHAR(500) NOT NULL`);
    await conn.query(`ALTER TABLE sync_logs MODIFY COLUMN direction ENUM('INBOUND_ODOO', 'INBOUND_HEW', 'EXPORT_BSC') NOT NULL, MODIFY COLUMN domain ENUM('FINANCE', 'HRIS', 'HEW_MAIN', 'SYSTEM') NOT NULL`);

    const defaultSarmutBaseParams = [
      [
        'CHEM_NITRIC',
        'Harga Chemical Nitric',
        'CHEMICAL',
        'Rp/kg',
        'CURRENCY',
        0,
        'AUTO_PO_REFERENCE',
        'nitric,asam nitrat',
        'Harga satuan acuan chemical Nitric Acid untuk perhitungan biaya CIP / sasaran mutu.',
        10,
      ],
      [
        'CHEM_CITRIC',
        'Harga Chemical Citric',
        'CHEMICAL',
        'Rp/kg',
        'CURRENCY',
        0,
        'AUTO_PO_REFERENCE',
        'citric,asam sitrat',
        'Harga satuan acuan chemical Citric Acid untuk perhitungan biaya CIP / sasaran mutu.',
        20,
      ],
      [
        'CHEM_SOIL',
        'Harga Chemical Soil',
        'CHEMICAL',
        'Rp/kg',
        'CURRENCY',
        0,
        'AUTO_PO_REFERENCE',
        'soil',
        'Harga satuan acuan chemical Soil untuk perhitungan biaya sanitasi / sasaran mutu.',
        30,
      ],
      [
        'UTIL_GAS',
        'Harga Gas',
        'ENERGI_UTILITAS',
        'Rp/m³',
        'CURRENCY',
        0,
        'AUTO_PO_REFERENCE',
        'gas,cng,pgn,lpg',
        'Harga satuan gas energi/utilitas pabrik untuk perhitungan efisiensi energi & sasaran mutu.',
        40,
      ],
      [
        'FIN_PREV_REVENUE',
        'Omset Bulan Sebelumnya',
        'KEUANGAN',
        'Rp',
        'CURRENCY',
        0,
        'AUTO_ODOO_REVENUE',
        null,
        'Realisasi omset / penjualan bersih bulan sebelumnya (N-1) sebagai basis rasio sasaran mutu.',
        50,
      ],
    ];

    for (const row of defaultSarmutBaseParams) {
      await conn.query(
        `INSERT IGNORE INTO sarmut_base_parameters
           (param_code, param_name, category, unit, value_format, decimal_places, source_mode, source_query, description, sort_order, is_active, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'system')`,
        row,
      );
    }
  } finally {
    conn.release();
  }
}

if (process.argv[1] === __filename) {
  runMigrations()
    .then(async () => {
      console.log('Migrations completed for hew_bsc_provider.');
      await pool.end();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('Migration failed:', err);
      await pool.end();
      process.exit(1);
    });
}
