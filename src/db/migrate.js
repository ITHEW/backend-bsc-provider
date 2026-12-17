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

    // Ensure 10 canonical active departments + CORP corporate scope parent exist before adding FKs
    const canonicalDepts = [
      ['F&A', 'FINANCE, ACCOUNTING, & TAX', 'FINANCIAL', 15.0, 1],
      ['MR', 'MANAGEMENT REPRESENTATIVE', 'INTERNAL_PROCESS', 10.0, 1],
      ['BOD', 'BOARD OF DIRECTORS', 'FINANCIAL', 15.0, 1],
      ['HX', 'HUMAN EXPERIENCE', 'LEARNING_GROWTH', 10.0, 1],
      ['GA', 'GENERAL AFFAIR', 'INTERNAL_PROCESS', 10.0, 1],
      ['QR&D', 'QUALITY RESEARCH & DEVELOPMENT', 'INTERNAL_PROCESS', 10.0, 1],
      ['SC', 'SUPPLY CHAIN', 'INTERNAL_PROCESS', 10.0, 1],
      ['PROC', 'PROCUREMENT', 'INTERNAL_PROCESS', 5.0, 1],
      ['PROD', 'PRODUKSI', 'INTERNAL_PROCESS', 10.0, 1],
      ['ENG', 'ENGINEERING', 'INTERNAL_PROCESS', 5.0, 1],
      ['CORP', 'CORPORATE / PERUSAHAAN', 'FINANCIAL', 0.0, 0],
    ];
    for (const [code, name, perspective, weight, isActive] of canonicalDepts) {
      await conn.query(
        `INSERT IGNORE INTO departments (dept_code, name, perspective_default, weight_pct, is_active)
         VALUES (?, ?, ?, ?, ?)`,
        [code, name, perspective, weight, isActive],
      );
    }

    // Backfill any historical/unregistered dept_code as inactive before applying FK constraints
    await conn.query(
      `INSERT IGNORE INTO departments (dept_code, name, perspective_default, weight_pct, is_active)
       SELECT DISTINCT src.dept_code, src.dept_code, 'INTERNAL_PROCESS', 0.00, 0
       FROM (
         SELECT dept_code FROM hris_objectives WHERE dept_code IS NOT NULL AND dept_code <> ''
         UNION
         SELECT owner_dept AS dept_code FROM hris_action_plans WHERE owner_dept IS NOT NULL AND owner_dept <> ''
         UNION
         SELECT dept_code FROM budget_adjustments WHERE dept_code IS NOT NULL AND dept_code <> ''
         UNION
         SELECT dept_code FROM budget_non_regular_requests WHERE dept_code IS NOT NULL AND dept_code <> ''
       ) AS src
       LEFT JOIN departments d ON d.dept_code = src.dept_code
       WHERE d.dept_code IS NULL`,
    );

    // Idempotent composite & FK-supporting indexes
    const indexChecks = [
      ['budget_adjustments', 'idx_ba_year_status_dept', 'ADD INDEX idx_ba_year_status_dept (fiscal_year, status, dept_code)'],
      ['hris_action_plans', 'idx_ap_owner_dept', 'ADD INDEX idx_ap_owner_dept (owner_dept)'],
      ['finance_ratio_snapshots', 'idx_ratio_snap_code', 'ADD INDEX idx_ratio_snap_code (ratio_code)'],
    ];
    for (const [table, indexName, alterClause] of indexChecks) {
      const [[exists]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?`,
        [dbName, table, indexName],
      );
      if (Number(exists.cnt) === 0) {
        await conn.query(`ALTER TABLE \`${table}\` ${alterClause}`);
      }
    }

    // Idempotent Foreign Key constraints
    const fkChecks = [
      [
        'budget_adjustments',
        'fk_ba_dept',
        'ADD CONSTRAINT fk_ba_dept FOREIGN KEY (dept_code) REFERENCES departments(dept_code) ON UPDATE CASCADE ON DELETE RESTRICT',
      ],
      [
        'budget_non_regular_requests',
        'fk_bnr_dept',
        'ADD CONSTRAINT fk_bnr_dept FOREIGN KEY (dept_code) REFERENCES departments(dept_code) ON UPDATE CASCADE ON DELETE RESTRICT',
      ],
      [
        'hris_objectives',
        'fk_obj_dept',
        'ADD CONSTRAINT fk_obj_dept FOREIGN KEY (dept_code) REFERENCES departments(dept_code) ON UPDATE CASCADE ON DELETE RESTRICT',
      ],
      [
        'hris_action_plans',
        'fk_ap_owner_dept',
        'ADD CONSTRAINT fk_ap_owner_dept FOREIGN KEY (owner_dept) REFERENCES departments(dept_code) ON UPDATE CASCADE ON DELETE RESTRICT',
      ],
      [
        'finance_ratio_snapshots',
        'fk_ratio_snap_config',
        'ADD CONSTRAINT fk_ratio_snap_config FOREIGN KEY (ratio_code) REFERENCES finance_ratio_configs(ratio_code) ON UPDATE CASCADE ON DELETE RESTRICT',
      ],
    ];
    for (const [table, constraintName, alterClause] of fkChecks) {
      const [[exists]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY'`,
        [dbName, table, constraintName],
      );
      if (Number(exists.cnt) === 0) {
        await conn.query(`ALTER TABLE \`${table}\` ${alterClause}`);
      }
    }

    // Idempotent CHECK constraints (MySQL 8.0.16+)
    const checkConstraints = [
      ['budget_adjustments', 'chk_ba_amount_positive', 'ADD CONSTRAINT chk_ba_amount_positive CHECK (amount_idr > 0)'],
      [
        'budget_adjustments',
        'chk_ba_transfer_coas',
        "ADD CONSTRAINT chk_ba_transfer_coas CHECK (adjustment_type <> 'TRANSFER' OR (source_coa_code IS NOT NULL AND source_coa_code <> '' AND source_coa_code <> target_coa_code))",
      ],
      [
        'budget_adjustments',
        'chk_ba_fiscal_year_match',
        'ADD CONSTRAINT chk_ba_fiscal_year_match CHECK (fiscal_year = CAST(LEFT(period, 4) AS UNSIGNED))',
      ],
      [
        'budget_non_regular_requests',
        'chk_bnr_amount_positive',
        'ADD CONSTRAINT chk_bnr_amount_positive CHECK (estimated_amount_idr > 0)',
      ],
    ];
    for (const [table, constraintName, alterClause] of checkConstraints) {
      const [[exists]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'CHECK'`,
        [dbName, table, constraintName],
      );
      if (Number(exists.cnt) === 0) {
        await conn.query(`ALTER TABLE \`${table}\` ${alterClause}`);
      }
    }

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
