CREATE TABLE IF NOT EXISTS departments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  dept_code VARCHAR(30) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  perspective_default VARCHAR(60) NOT NULL DEFAULT 'INTERNAL_PROCESS',
  weight_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS periods (
  id INT AUTO_INCREMENT PRIMARY KEY,
  period CHAR(7) NOT NULL UNIQUE,
  year SMALLINT NOT NULL,
  month TINYINT NOT NULL,
  status ENUM('OPEN', 'CLOSED') NOT NULL DEFAULT 'OPEN',
  revenue_target_idr DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  revenue_actual_idr DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  revenue_ytd_target_idr DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  revenue_ytd_actual_idr DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  closed_by VARCHAR(100) NULL,
  closed_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS finance_coa_snapshots (
  id INT AUTO_INCREMENT PRIMARY KEY,
  period CHAR(7) NOT NULL,
  coa_code VARCHAR(30) NOT NULL,
  coa_name VARCHAR(150) NOT NULL,
  coa_group VARCHAR(80) NOT NULL,
  amount_idr DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  source_ref VARCHAR(120) NULL,
  synced_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_coa_period_code (period, coa_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS finance_ratio_configs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ratio_code VARCHAR(40) NOT NULL UNIQUE,
  ratio_name VARCHAR(120) NOT NULL,
  category VARCHAR(50) NOT NULL,
  category_weight_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  ratio_weight_pts DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  polarity ENUM('Naik', 'Turun', 'Rentang') NOT NULL DEFAULT 'Naik',
  unit VARCHAR(30) NOT NULL DEFAULT '%',
  default_target DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  target_min DECIMAL(12,2) NULL,
  target_max DECIMAL(12,2) NULL,
  formula_text VARCHAR(255) NULL,
  coa_refs_json JSON NULL,
  linked_kpi_code VARCHAR(50) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS finance_ratio_snapshots (
  id INT AUTO_INCREMENT PRIMARY KEY,
  period CHAR(7) NOT NULL,
  period_type ENUM('MONTHLY', 'YTD') NOT NULL DEFAULT 'MONTHLY',
  ratio_code VARCHAR(40) NOT NULL,
  target DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  actual DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  achievement_pct DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  status VARCHAR(50) NOT NULL DEFAULT 'Di Bawah Target',
  numerator_val DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  denominator_val DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  approval_status ENUM('DRAFT', 'APPROVED') NOT NULL DEFAULT 'DRAFT',
  approved_by VARCHAR(100) NULL,
  approved_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ratio_snap (period, period_type, ratio_code),
  INDEX idx_ratio_snap_code (ratio_code),
  CONSTRAINT fk_ratio_snap_config FOREIGN KEY (ratio_code) REFERENCES finance_ratio_configs(ratio_code) ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hris_workforce_metrics (
  id INT AUTO_INCREMENT PRIMARY KEY,
  period CHAR(7) NOT NULL UNIQUE,
  fte_count INT NOT NULL DEFAULT 0,
  effective_work_hours DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  payroll_expense_idr DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  source_system VARCHAR(50) NOT NULL DEFAULT 'HRIS',
  updated_by VARCHAR(100) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hris_objectives (
  id INT AUTO_INCREMENT PRIMARY KEY,
  external_target_id INT NULL UNIQUE,
  parent_target_id INT NULL,
  dept_code VARCHAR(30) NOT NULL,
  kpi_code VARCHAR(50) NOT NULL UNIQUE,
  kpi_name VARCHAR(500) NOT NULL,
  metric_name VARCHAR(500) NULL,
  perspective VARCHAR(60) NOT NULL DEFAULT 'INTERNAL_PROCESS',
  scope_type VARCHAR(30) NOT NULL DEFAULT 'DEPARTMENT',
  bsc_category VARCHAR(30) NOT NULL DEFAULT 'COA_OBJECTIVE',
  section_name VARCHAR(120) NULL,
  frequency VARCHAR(30) NULL,
  owner_name VARCHAR(150) NULL,
  owner_job_name VARCHAR(100) NULL,
  driver_ratio_category VARCHAR(50) NOT NULL DEFAULT 'Profitabilitas',
  coa_bridge_note VARCHAR(120) NULL,
  coa_codes_json JSON NULL,
  formula_text VARCHAR(500) NULL,
  scoring_rules_json JSON NULL,
  key_initiative TEXT NULL,
  record_note VARCHAR(255) NULL,
  default_target DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  polarity ENUM('Naik', 'Turun', 'Rentang') NOT NULL DEFAULT 'Naik',
  unit VARCHAR(40) NOT NULL DEFAULT '%',
  weight_pct DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  elasticity DECIMAL(4,2) NOT NULL DEFAULT 0.50,
  is_locked TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_obj_dept (dept_code),
  INDEX idx_obj_scope (scope_type),
  CONSTRAINT fk_obj_dept FOREIGN KEY (dept_code) REFERENCES departments(dept_code) ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hris_objective_realizations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  objective_id INT NOT NULL,
  period CHAR(7) NOT NULL,
  target DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  actual DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  target_min DECIMAL(18,2) NULL,
  target_max DECIMAL(18,2) NULL,
  achievement_pct DECIMAL(8,2) NOT NULL DEFAULT 0.00,
  status VARCHAR(50) NOT NULL DEFAULT 'Waspada',
  data_source VARCHAR(40) NOT NULL DEFAULT 'HRIS',
  evidence_url VARCHAR(500) NULL,
  notes TEXT NULL,
  approval_status ENUM('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED') NOT NULL DEFAULT 'DRAFT',
  source_version INT NOT NULL DEFAULT 1,
  updated_by VARCHAR(100) NULL,
  approved_by VARCHAR(100) NULL,
  approved_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_obj_real_period (objective_id, period),
  CONSTRAINT fk_obj_real_objective FOREIGN KEY (objective_id) REFERENCES hris_objectives(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hris_action_plans (
  id INT AUTO_INCREMENT PRIMARY KEY,
  external_action_plan_id INT NULL UNIQUE,
  objective_id INT NULL,
  period CHAR(7) NOT NULL,
  title VARCHAR(500) NOT NULL,
  owner_dept VARCHAR(30) NOT NULL,
  action_category VARCHAR(40) NULL,
  progress_pct INT NOT NULL DEFAULT 0,
  status VARCHAR(50) NOT NULL DEFAULT 'On Progress',
  evidence_url VARCHAR(500) NULL,
  due_date DATE NULL,
  created_by VARCHAR(100) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ap_owner_dept (owner_dept),
  CONSTRAINT fk_action_obj FOREIGN KEY (objective_id) REFERENCES hris_objectives(id) ON DELETE SET NULL,
  CONSTRAINT fk_ap_owner_dept FOREIGN KEY (owner_dept) REFERENCES departments(dept_code) ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sync_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  direction ENUM('INBOUND_ODOO', 'INBOUND_HEW', 'EXPORT_BSC') NOT NULL,
  domain ENUM('FINANCE', 'HRIS', 'HEW_MAIN', 'SYSTEM') NOT NULL,
  period CHAR(7) NULL,
  idempotency_key VARCHAR(120) NOT NULL UNIQUE,
  status VARCHAR(40) NOT NULL DEFAULT 'SUCCESS',
  records_count INT NOT NULL DEFAULT 0,
  message TEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS coa_master (
  id INT AUTO_INCREMENT PRIMARY KEY,
  coa_code VARCHAR(40) NOT NULL UNIQUE,
  coa_name VARCHAR(255) NOT NULL,
  statement_type ENUM('PNL', 'BALANCE_SHEET') NOT NULL DEFAULT 'PNL',
  account_group VARCHAR(120) NOT NULL DEFAULT 'Operasional',
  owner_depts_json JSON NULL,
  notes VARCHAR(500) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_coa_stmt (statement_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  actor_username VARCHAR(100) NOT NULL,
  actor_group INT NULL,
  actor_dept VARCHAR(30) NULL,
  action VARCHAR(60) NOT NULL,
  entity_type VARCHAR(60) NOT NULL,
  entity_id VARCHAR(60) NULL,
  period CHAR(7) NULL,
  summary VARCHAR(500) NULL,
  before_json JSON NULL,
  after_json JSON NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_audit_entity (entity_type, created_at),
  INDEX idx_audit_period (period)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sarmut_base_parameters (
  id INT AUTO_INCREMENT PRIMARY KEY,
  param_code VARCHAR(60) NOT NULL UNIQUE,
  param_name VARCHAR(200) NOT NULL,
  category VARCHAR(60) NOT NULL DEFAULT 'UMUM',
  unit VARCHAR(40) NOT NULL DEFAULT 'Rp',
  value_format ENUM('CURRENCY', 'NUMBER', 'PERCENT') NOT NULL DEFAULT 'CURRENCY',
  decimal_places TINYINT NOT NULL DEFAULT 0,
  source_mode ENUM('MANUAL', 'AUTO_ODOO_REVENUE', 'AUTO_PO_REFERENCE') NOT NULL DEFAULT 'MANUAL',
  source_query VARCHAR(255) NULL,
  description VARCHAR(500) NULL,
  sort_order INT NOT NULL DEFAULT 100,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_by VARCHAR(100) NULL,
  updated_by VARCHAR(100) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_sbp_cat_sort (category, sort_order, is_active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sarmut_base_values (
  id INT AUTO_INCREMENT PRIMARY KEY,
  period CHAR(7) NOT NULL,
  parameter_id INT NOT NULL,
  value_num DECIMAL(20,4) NULL,
  source_type ENUM('MANUAL', 'COPIED_PREV_MONTH', 'ODOO_REVENUE', 'ODOO_PO_REF') NOT NULL DEFAULT 'MANUAL',
  source_detail_json JSON NULL,
  effective_date DATE NULL,
  notes VARCHAR(500) NULL,
  status ENUM('DRAFT', 'PUBLISHED') NOT NULL DEFAULT 'DRAFT',
  revision_no INT NOT NULL DEFAULT 1,
  revision_reason VARCHAR(500) NULL,
  published_by VARCHAR(100) NULL,
  published_at DATETIME NULL,
  updated_by VARCHAR(100) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_sbv_period_param (period, parameter_id),
  INDEX idx_sbv_period_status (period, status),
  CONSTRAINT fk_sbv_param FOREIGN KEY (parameter_id) REFERENCES sarmut_base_parameters(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS budget_adjustments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  request_no VARCHAR(40) NOT NULL UNIQUE,
  adjustment_type ENUM('TOP_UP', 'TRANSFER') NOT NULL,
  dept_code VARCHAR(30) NOT NULL,
  dept_name VARCHAR(150) NULL,
  fiscal_year SMALLINT NOT NULL,
  period CHAR(7) NOT NULL,
  source_coa_code VARCHAR(40) NULL,
  source_coa_name VARCHAR(255) NULL,
  target_coa_code VARCHAR(40) NOT NULL,
  target_coa_name VARCHAR(255) NOT NULL,
  amount_idr DECIMAL(18,2) NOT NULL,
  reason TEXT NOT NULL,
  reference_note VARCHAR(255) NULL,
  status ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
  requested_by VARCHAR(100) NOT NULL,
  reviewed_by VARCHAR(100) NULL,
  reviewed_at DATETIME NULL,
  review_notes VARCHAR(500) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ba_type_status (adjustment_type, status),
  INDEX idx_ba_dept_year (dept_code, fiscal_year, period),
  INDEX idx_ba_period_status (period, status),
  INDEX idx_ba_year_status_dept (fiscal_year, status, dept_code),
  CONSTRAINT fk_ba_dept FOREIGN KEY (dept_code) REFERENCES departments(dept_code) ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT chk_ba_amount_positive CHECK (amount_idr > 0),
  CONSTRAINT chk_ba_transfer_coas CHECK (
    adjustment_type <> 'TRANSFER'
    OR (source_coa_code IS NOT NULL AND source_coa_code <> '' AND source_coa_code <> target_coa_code)
  ),
  CONSTRAINT chk_ba_fiscal_year_match CHECK (fiscal_year = CAST(LEFT(period, 4) AS UNSIGNED))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS budget_non_regular_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  request_no VARCHAR(40) NOT NULL UNIQUE,
  dept_code VARCHAR(30) NOT NULL,
  dept_name VARCHAR(150) NULL,
  target_period CHAR(7) NOT NULL,
  title VARCHAR(200) NOT NULL,
  category VARCHAR(60) NOT NULL DEFAULT 'OPERASIONAL',
  coa_code VARCHAR(40) NULL,
  coa_name VARCHAR(255) NULL,
  estimated_amount_idr DECIMAL(18,2) NOT NULL,
  urgency ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL') NOT NULL DEFAULT 'MEDIUM',
  expected_date DATE NULL,
  description TEXT NOT NULL,
  status ENUM('SUBMITTED', 'REVIEWED', 'PLANNED', 'DEFERRED', 'REJECTED') NOT NULL DEFAULT 'SUBMITTED',
  requested_by VARCHAR(100) NOT NULL,
  finance_notes VARCHAR(500) NULL,
  finance_reviewed_by VARCHAR(100) NULL,
  finance_reviewed_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_bnr_period_status (target_period, status),
  INDEX idx_bnr_dept_period (dept_code, target_period),
  CONSTRAINT fk_bnr_dept FOREIGN KEY (dept_code) REFERENCES departments(dept_code) ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT chk_bnr_amount_positive CHECK (estimated_amount_idr > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
