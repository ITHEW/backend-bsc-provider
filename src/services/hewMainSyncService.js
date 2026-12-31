import crypto from 'node:crypto';
import pool from '../db/pool.js';

export const HEW_CANONICAL_DEPARTMENTS = [
  { id: 1, dept_code: 'F&A', name: 'FINANCE, ACCOUNTING, & TAX', perspective_default: 'FINANCIAL', weight_pct: 15.0 },
  { id: 2, dept_code: 'MR', name: 'MANAGEMENT REPRESENTATIVE', perspective_default: 'INTERNAL_PROCESS', weight_pct: 10.0 },
  { id: 3, dept_code: 'BOD', name: 'BOARD OF DIRECTORS', perspective_default: 'FINANCIAL', weight_pct: 15.0 },
  { id: 4, dept_code: 'HX', name: 'HUMAN EXPERIENCE', perspective_default: 'LEARNING_GROWTH', weight_pct: 10.0 },
  { id: 5, dept_code: 'GA', name: 'GENERAL AFFAIR', perspective_default: 'INTERNAL_PROCESS', weight_pct: 10.0 },
  { id: 6, dept_code: 'QR&D', name: 'QUALITY RESEARCH & DEVELOPMENT', perspective_default: 'INTERNAL_PROCESS', weight_pct: 10.0 },
  { id: 7, dept_code: 'SC', name: 'SUPPLY CHAIN', perspective_default: 'INTERNAL_PROCESS', weight_pct: 10.0 },
  { id: 8, dept_code: 'PROC', name: 'PROCUREMENT', perspective_default: 'INTERNAL_PROCESS', weight_pct: 5.0 },
  { id: 9, dept_code: 'PROD', name: 'PRODUKSI', perspective_default: 'INTERNAL_PROCESS', weight_pct: 10.0 },
  { id: 10, dept_code: 'ENG', name: 'ENGINEERING', perspective_default: 'INTERNAL_PROCESS', weight_pct: 5.0 },
];

const LEGACY_PLACEHOLDER_DEPT_CODES = ['FAT', 'HC', 'OPS', 'QLT', 'RND', 'SCM'];

function mapDirectionToPolarity(direction) {
  const d = String(direction || 'INCREASE').toUpperCase();
  if (d === 'DECREASE') return 'Turun';
  return 'Naik';
}

function mapDriverCategory(target) {
  const perspective = String(target.perspective || '').toUpperCase();
  const dept = String(target.department_code || '').toUpperCase();
  const text = `${target.code || ''} ${target.name || ''} ${target.metric_name || ''}`.toLowerCase();

  if (perspective === 'FINANCIAL') {
    if (text.includes('kas') || text.includes('piutang') || text.includes('collection') || text.includes('anggaran') || text.includes('budget')) {
      return 'Likuiditas';
    }
    return 'Profitabilitas';
  }
  if (perspective === 'LEARNING_GROWTH') return 'Produktivitas';
  if (dept === 'SC' || text.includes('stok') || text.includes('inventory') || text.includes('gudang') || text.includes('pengiriman')) {
    return 'Aktivitas';
  }
  return 'Produktivitas';
}

function mapAchievementStatus(achievementPct, hasFilledResult) {
  if (!hasFilledResult) return 'Belum Dinilai';
  if (achievementPct >= 100) return 'Tercapai';
  if (achievementPct >= 80) return 'Waspada';
  return 'Di Bawah Target';
}

function mapActionPlanStatus(rawStatus) {
  const s = String(rawStatus || '').toUpperCase();
  if (s === 'DONE' || s === 'COMPLETED') return 'Completed';
  if (s === 'CANCELLED') return 'Cancelled';
  return 'On Progress';
}

export const EXCEL_COA_BRIDGE_MAP = {
  // 5 CORPORATE TARGETS
  'CORP-2026-001': { bsc_category: 'COA_OBJECTIVE', driver: 'Profitabilitas', bridge: 'CoA 41100000 · Penjualan (Omset)' },
  'CORP-2026-002': { bsc_category: 'COA_OBJECTIVE', driver: 'Profitabilitas', bridge: 'CoA 41100000/51000001/61100102 · NPM' },
  'CORP-2026-003': { bsc_category: 'COA_OBJECTIVE', driver: 'Profitabilitas', bridge: 'CoA 11110001-12291002 · ROA' },
  'CORP-2026-004': { bsc_category: 'INITIATIVE', driver: 'Profitabilitas', bridge: 'INISIATIF · INDUK KEPUASAN PELANGGAN' },
  'CORP-2026-005': { bsc_category: 'COA_OBJECTIVE', driver: 'Likuiditas', bridge: 'CoA ALL · KESESUAIAN BUDGET DEPT' },

  // 19 OBJECTIVE DEPARTEMEN (LANGSUNG MEMENGARUHI COA)
  'ENG-SM-2026-001': { bsc_category: 'COA_OBJECTIVE', driver: 'Produktivitas', bridge: 'CoA 51100443/51100460 · Sparepart & Mesin' },
  'ENG-SM-2026-002': { bsc_category: 'COA_OBJECTIVE', driver: 'Aktivitas', bridge: 'CoA 51100443/63110051 · Anggaran Sparepart' },
  'GA-SM-2026-003': { bsc_category: 'COA_OBJECTIVE', driver: 'Profitabilitas', bridge: 'CoA 51100432/81100013 · Limbah & Rongsok' },
  'GA-SM-2026-006': { bsc_category: 'COA_OBJECTIVE', driver: 'Aktivitas', bridge: 'CoA 51100461/63110023 · Maintenance Aset' },
  'HX-SM-2026-001': { bsc_category: 'COA_OBJECTIVE', driver: 'Produktivitas', bridge: 'CoA 61100121/51100200 · Training & BTKTL' },
  'HX-SM-2026-002': { bsc_category: 'COA_OBJECTIVE', driver: 'Produktivitas', bridge: 'CoA 61100112/61100122 · Lembur & MCU' },
  'PROC-SM-2026-002': { bsc_category: 'COA_OBJECTIVE', driver: 'Aktivitas', bridge: 'CoA 51000001/51100900 · HPP & Ongkir Beli' },
  'PROD-SM-2026-001': { bsc_category: 'COA_OBJECTIVE', driver: 'Produktivitas', bridge: 'CoA 51100200-51100312 · BTKL & BTKTL' },
  'PROD-SM-2026-002': { bsc_category: 'COA_OBJECTIVE', driver: 'Produktivitas', bridge: 'CoA 51100200/51100411 · Efisiensi Gas & Idle' },
  'PROD-SM-2026-003': { bsc_category: 'COA_OBJECTIVE', driver: 'Profitabilitas', bridge: 'CoA 51100460/51100400 · Overhead & OEE' },
  'PROD-SM-2026-004': { bsc_category: 'COA_OBJECTIVE', driver: 'Profitabilitas', bridge: 'CoA 51000001 · HPP / Biaya Reject Proses' },
  'QRND-SM-2026-001': { bsc_category: 'COA_OBJECTIVE', driver: 'Produktivitas', bridge: 'CoA 63110101/51100600 · Sample & Lab R&D' },
  'QRND-SM-2026-002': { bsc_category: 'COA_OBJECTIVE', driver: 'Profitabilitas', bridge: 'CoA 41100000/61000010 · Penjualan NPD & Promo' },
  'QRND-SM-2026-003': { bsc_category: 'COA_OBJECTIVE', driver: 'Profitabilitas', bridge: 'CoA 51000002/51100600 · Reproses & Sample QA' },
  'SC-SM-2026-001': { bsc_category: 'COA_OBJECTIVE', driver: 'Likuiditas', bridge: 'CoA 91100091/11300010 · Penyesuaian Stok' },
  'SC-SM-2026-002': { bsc_category: 'COA_OBJECTIVE', driver: 'Profitabilitas', bridge: 'CoA 42100002/42100006 · Biaya Kirim & Muat' },
  'SC-SM-2026-003': { bsc_category: 'COA_OBJECTIVE', driver: 'Aktivitas', bridge: 'CoA 41100000/11300010 · Service Level & RM' },
  'SC-SM-2026-004': { bsc_category: 'COA_OBJECTIVE', driver: 'Aktivitas', bridge: 'CoA 11300010-11300070 · Persediaan & ITO' },
  'SC-SM-2026-005': { bsc_category: 'COA_OBJECTIVE', driver: 'Likuiditas', bridge: 'CoA 91100091/63110035 · Gudang & Variance' },

  // 12 INISIATIF (NON-COA / KEPATUHAN & LEAD)
  'MR-SM-2026-001': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (Monitoring)' },
  'MR-SM-2026-002': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (Audit Internal)' },
  'MR-SM-2026-003': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (HACCP/ISO/BPOM)' },
  'ENG-SM-2026-003': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (HACCP/PRP/CCP)' },
  'QRND-SM-2026-004': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (HACCP/PRP/CCP)' },
  'PROD-SM-2026-005': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (HACCP/PRP/CCP)' },
  'SC-SM-2026-006': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (HACCP/PRP/CCP)' },
  'GA-SM-2026-001': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (Safety LTI)' },
  'GA-SM-2026-002': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (Kesehatan PAK)' },
  'GA-SM-2026-004': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (SLA Uptime IT)' },
  'GA-SM-2026-005': { bsc_category: 'INITIATIVE', driver: 'Produktivitas', bridge: 'INISIATIF · NON-COA (Legal & Izin)' },
  'PROC-SM-2026-001': { bsc_category: 'INITIATIVE', driver: 'Profitabilitas', bridge: 'INISIATIF · NON-COA (Kepuasan Layanan)' },
};

function classifyBscMetadata(target, parentCode = null) {
  const code = String(target.code || '').trim().toUpperCase();
  if (EXCEL_COA_BRIDGE_MAP[code]) {
    return EXCEL_COA_BRIDGE_MAP[code];
  }
  if (parentCode && EXCEL_COA_BRIDGE_MAP[parentCode]) {
    const parentRule = EXCEL_COA_BRIDGE_MAP[parentCode];
    const isSection = String(target.scope_type || '').toUpperCase() === 'SECTION';
    return {
      bsc_category: isSection ? 'INITIATIVE' : parentRule.bsc_category,
      driver: parentRule.driver,
      bridge: isSection || parentRule.bsc_category === 'INITIATIVE'
        ? `INISIATIF · SECTION (${parentCode})`
        : `${parentRule.bridge.split(' · ')[0]} · SECTION`,
    };
  }
  const text = `${code} ${target.name || ''}`.toLowerCase();
  const isSection = String(target.scope_type || '').toUpperCase() === 'SECTION';
  if (isSection || text.includes('haccp') || text.includes('audit') || text.includes('monitoring') || text.includes('ijin') || text.includes('izin') || text.includes('lti')) {
    return { bsc_category: 'INITIATIVE', driver: isSection ? mapDriverCategory(target) : 'Produktivitas', bridge: isSection ? 'INISIATIF · SECTION' : 'INISIATIF · NON-COA' };
  }
  return {
    bsc_category: 'COA_OBJECTIVE',
    driver: mapDriverCategory(target),
    bridge: `${target.data_source || 'MANUAL'} · ${target.scope_type || 'DEPARTMENT'}`,
  };
}

function inferSectionName(target, kpiCode, scopeType) {
  if (target.section_name && String(target.section_name).trim()) {
    return String(target.section_name).trim().slice(0, 120);
  }
  if (scopeType === 'CORPORATE') return 'Korporat';
  const code = String(kpiCode || '').toUpperCase();
  if (code.startsWith('GA-B17-')) return 'HSE';
  if (code.startsWith('GA-B15-')) return 'GENERAL AFFAIR';
  if (code.startsWith('QRD-B30-')) return 'R&D';
  if (code.startsWith('QRD-B33-')) return 'QC LAB';
  return null;
}

export function mapHewTargetToObjectiveRow(target, resultEntry = null, scoreEntry = null, parentCode = null) {
  const rawDeptCode = target.department_code ? String(target.department_code).trim().toUpperCase() : '';
  const scopeType = String(target.scope_type || (rawDeptCode ? 'DEPARTMENT' : 'CORPORATE')).toUpperCase();
  const deptCode = scopeType === 'CORPORATE' ? 'CORP' : (rawDeptCode || 'BOD');
  const summary = resultEntry?.summary || null;

  const hasFilledResult = Boolean(
    summary &&
    ((Number(summary.filled_periods || 0) > 0) ||
      (summary.latest_actual_value !== null && summary.latest_actual_value !== undefined) ||
      (summary.result_value !== null && summary.result_value !== undefined)),
  );

  const actualValue = hasFilledResult
    ? Number(summary.latest_actual_value ?? summary.result_value ?? scoreEntry?.actual_value ?? 0)
    : Number(scoreEntry?.actual_value ?? 0);

  const achievementPct = hasFilledResult
    ? Number(summary.achievement_percent ?? summary.latest_period_achievement_percent ?? scoreEntry?.achievement_percent ?? 0)
    : 0;

  const targetValue = Number(target.target_value ?? 0);
  const weightPct = Number(target.weight ?? scoreEntry?.weight ?? 0);

  const evidenceHint = summary?.latest_period_key
    ? `HEW Period ${summary.latest_period_key} (${summary.filled_periods}/${summary.total_periods} terisi)`
    : null;

  const classification = classifyBscMetadata(target, parentCode);

  return {
    external_target_id: Number(target.id),
    parent_target_id: target.parent_target_id ? Number(target.parent_target_id) : null,
    dept_code: deptCode,
    kpi_code: String(target.code || `HEW-${target.id}`).slice(0, 50),
    kpi_name: String(target.name || target.metric_name || `Target ${target.id}`).slice(0, 500),
    metric_name: target.metric_name ? String(target.metric_name).slice(0, 500) : null,
    perspective: String(target.perspective || 'INTERNAL_PROCESS').toUpperCase(),
    scope_type: scopeType,
    bsc_category: classification.bsc_category,
    section_name: inferSectionName(target, target.code, scopeType),
    frequency: target.frequency ? String(target.frequency).slice(0, 30) : null,
    owner_name: target.owner_name ? String(target.owner_name).slice(0, 150) : null,
    owner_job_name: target.owner_job_name ? String(target.owner_job_name).slice(0, 100) : null,
    driver_ratio_category: classification.driver,
    coa_bridge_note: classification.bridge.slice(0, 120),
    polarity: mapDirectionToPolarity(target.direction),
    unit: String(target.unit || '%').slice(0, 40),
    weight_pct: Number.isFinite(weightPct) ? weightPct : 0,
    elasticity: target.data_source === 'FINANCE_METRIC' || target.data_source === 'FINANCE_RATIO' ? 0.5 : 0.25,
    is_locked: target.data_source === 'FINANCE_METRIC' || target.data_source === 'FINANCE_RATIO' ? 1 : 0,
    is_active: String(target.status || 'ACTIVE').toUpperCase() === 'ACTIVE' ? 1 : 0,
    target: Number.isFinite(targetValue) ? targetValue : 0,
    actual: Number.isFinite(actualValue) ? actualValue : 0,
    achievement_pct: Number.isFinite(achievementPct) ? achievementPct : 0,
    status: mapAchievementStatus(achievementPct, hasFilledResult),
    data_source: String(target.data_source || 'HEW_API').slice(0, 40),
    evidence_url: evidenceHint,
    approval_status: String(target.approval_status || '').toUpperCase() === 'APPROVED' ? 'APPROVED' : 'DRAFT',
    approved_by: target.reviewed_by || null,
    approved_at: target.reviewed_at ? new Date(target.reviewed_at) : null,
  };
}

async function fetchHewJson(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      throw new Error(json?.message || json?.error || `HTTP ${res.status} dari ${url}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function loginHewMain({
  baseUrl = process.env.HEW_API_BASE_URL || 'https://herbaemas.com',
  username = process.env.HEW_API_USERNAME,
  password = process.env.HEW_API_PASSWORD,
  timeoutMs = Number(process.env.HEW_API_TIMEOUT_MS || 15000),
} = {}) {
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  if (!cleanBase || !username || !password) {
    throw new Error('Konfigurasi HEW_API_BASE_URL, HEW_API_USERNAME, dan HEW_API_PASSWORD wajib diisi.');
  }

  const loginJson = await fetchHewJson(
    `${cleanBase}/login`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    },
    timeoutMs,
  );

  const token = loginJson?.refreshToken || loginJson?.token;
  if (!token || loginJson?.kode === 500) {
    throw new Error(loginJson?.message || 'Login ke API utama HEW gagal: token tidak tersedia.');
  }

  return token;
}

export async function syncHewMainTargets({
  period = '2026-10',
  cycleId = null,
  baseUrl = process.env.HEW_API_BASE_URL || 'https://herbaemas.com',
  username = process.env.HEW_API_USERNAME,
  password = process.env.HEW_API_PASSWORD,
  timeoutMs = Number(process.env.HEW_API_TIMEOUT_MS || 15000),
} = {}) {
  const cleanBase = String(baseUrl).replace(/\/+$/, '');
  const token = await loginHewMain({ baseUrl: cleanBase, username, password, timeoutMs });
  const headers = {
    Authorization: `Bearer ${token}`,
    'x-username': String(username),
  };

  const [deptJson, cycleJson] = await Promise.all([
    fetchHewJson(`${cleanBase}/hr/organization/departments`, { headers }, timeoutMs),
    fetchHewJson(`${cleanBase}/performance/cycles`, { headers }, timeoutMs),
  ]);

  const departments = Array.isArray(deptJson?.data)
    ? deptJson.data
    : (Array.isArray(deptJson) ? deptJson : HEW_CANONICAL_DEPARTMENTS);
  const cycles = Array.isArray(cycleJson?.data) ? cycleJson.data : [];

  const targetCycle = cycleId
    ? cycles.find((c) => Number(c.id) === Number(cycleId))
    : (cycles.find((c) => String(c.status).toUpperCase() === 'OPEN') || cycles[0]);

  if (!targetCycle) {
    throw new Error('Tidak ditemukan performance cycle aktif pada API HEW utama.');
  }

  const [targetsJson, resultsJson, scoresJson] = await Promise.all([
    fetchHewJson(`${cleanBase}/performance/targets?cycle_id=${targetCycle.id}`, { headers }, timeoutMs),
    fetchHewJson(`${cleanBase}/performance/results?cycle_id=${targetCycle.id}`, { headers }, timeoutMs),
    fetchHewJson(`${cleanBase}/performance/scores?cycle_id=${targetCycle.id}`, { headers }, timeoutMs),
  ]);

  const rawTargets = Array.isArray(targetsJson?.data) ? targetsJson.data : [];
  const rawResults = Array.isArray(resultsJson?.data?.targets) ? resultsJson.data.targets : [];
  const scoreDepts = Array.isArray(scoresJson?.data?.departments) ? scoresJson.data.departments : [];

  const resultByTargetId = new Map(rawResults.map((r) => [Number(r.target?.id || r.target_id), r]));
  const scoreByTargetId = new Map();
  for (const d of scoreDepts) {
    for (const t of (d.targets || [])) {
      scoreByTargetId.set(Number(t.target_id || t.id), t);
    }
  }

  // Fetch action plans per department in parallel
  const deptActionResults = await Promise.all(
    departments.map(async (d) => {
      const deptId = d.id ?? d.department_id;
      const deptCode = String(d.code || d.department_code || '').toUpperCase();
      if (!deptId) return { deptCode, plans: [] };
      try {
        const apJson = await fetchHewJson(
          `${cleanBase}/performance/action-plans?cycle_id=${targetCycle.id}&department_id=${deptId}`,
          { headers },
          timeoutMs,
        );
        return {
          deptCode,
          plans: Array.isArray(apJson?.data?.action_plans) ? apJson.data.action_plans : [],
        };
      } catch {
        return { deptCode, plans: [] };
      }
    }),
  );

  const [yearNum, monthNum] = period.split('-').map(Number);

  const conn = await pool.getConnection();
  let objectivesSynced = 0;
  let actionPlansSynced = 0;

  try {
    await conn.beginTransaction();

    await conn.query(
      `INSERT IGNORE INTO periods (period, year, month, status) VALUES (?, ?, ?, 'OPEN')`,
      [period, yearNum || 2026, monthNum || 10],
    );

    // Activate canonical 10 HEW departments & deactivate legacy placeholder codes
    const placeholders = LEGACY_PLACEHOLDER_DEPT_CODES.map(() => '?').join(',');
    await conn.query(`UPDATE departments SET is_active = 0 WHERE dept_code IN (${placeholders})`, LEGACY_PLACEHOLDER_DEPT_CODES);

    for (const d of departments) {
      const code = String(d.code || d.dept_code || '').trim().toUpperCase();
      const name = String(d.name || d.department_name || code).trim();
      const canon = HEW_CANONICAL_DEPARTMENTS.find((c) => c.dept_code === code);
      await conn.query(
        `INSERT INTO departments (dept_code, name, perspective_default, weight_pct, is_active)
         VALUES (?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE
           name = VALUES(name),
           perspective_default = VALUES(perspective_default),
           is_active = 1`,
        [code, name, canon?.perspective_default || 'INTERNAL_PROCESS', canon?.weight_pct || 10.0],
      );
    }

    // Deactivate old synthetic seed objectives without external_target_id
    await conn.query('UPDATE hris_objectives SET is_active = 0 WHERE external_target_id IS NULL');

    const objectiveIdByExternalTargetId = new Map();
    const rawCodeById = new Map(rawTargets.map((t) => [Number(t.id), String(t.code || '').toUpperCase()]));

    for (const rawTarget of rawTargets) {
      const resultEntry = resultByTargetId.get(Number(rawTarget.id)) || null;
      const scoreEntry = scoreByTargetId.get(Number(rawTarget.id)) || null;
      const parentCode = rawTarget.parent_target_id ? rawCodeById.get(Number(rawTarget.parent_target_id)) || null : null;
      const mapped = mapHewTargetToObjectiveRow(rawTarget, resultEntry, scoreEntry, parentCode);

      await conn.query(
        `INSERT INTO hris_objectives
           (external_target_id, parent_target_id, dept_code, kpi_code, kpi_name, metric_name,
            perspective, scope_type, bsc_category, section_name, frequency, owner_name, owner_job_name,
            driver_ratio_category, coa_bridge_note, polarity, unit, weight_pct, elasticity, is_locked, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           external_target_id = VALUES(external_target_id),
           parent_target_id = VALUES(parent_target_id),
           dept_code = VALUES(dept_code),
           kpi_code = VALUES(kpi_code),
           kpi_name = VALUES(kpi_name),
           metric_name = VALUES(metric_name),
           perspective = VALUES(perspective),
           scope_type = VALUES(scope_type),
           bsc_category = IF(coa_codes_json IS NULL, VALUES(bsc_category), bsc_category),
           section_name = COALESCE(NULLIF(VALUES(section_name), ''), section_name),
           frequency = VALUES(frequency),
           owner_name = VALUES(owner_name),
           owner_job_name = VALUES(owner_job_name),
           driver_ratio_category = VALUES(driver_ratio_category),
           coa_bridge_note = IF(coa_codes_json IS NULL, VALUES(coa_bridge_note), coa_bridge_note),
           polarity = VALUES(polarity),
           unit = VALUES(unit),
           weight_pct = VALUES(weight_pct),
           elasticity = VALUES(elasticity),
           is_locked = VALUES(is_locked),
           is_active = VALUES(is_active)`,
        [
          mapped.external_target_id,
          mapped.parent_target_id,
          mapped.dept_code,
          mapped.kpi_code,
          mapped.kpi_name,
          mapped.metric_name,
          mapped.perspective,
          mapped.scope_type,
          mapped.bsc_category,
          mapped.section_name,
          mapped.frequency,
          mapped.owner_name,
          mapped.owner_job_name,
          mapped.driver_ratio_category,
          mapped.coa_bridge_note,
          mapped.polarity,
          mapped.unit,
          mapped.weight_pct,
          mapped.elasticity,
          mapped.is_locked,
          mapped.is_active,
        ],
      );

      const [[objRow]] = await conn.query(
        'SELECT id FROM hris_objectives WHERE kpi_code = ? OR external_target_id = ? LIMIT 1',
        [mapped.kpi_code, mapped.external_target_id],
      );
      if (objRow) {
        objectiveIdByExternalTargetId.set(mapped.external_target_id, objRow.id);

        await conn.query(
          `INSERT INTO hris_objective_realizations
             (objective_id, period, target, actual, achievement_pct, status, data_source, evidence_url,
              approval_status, updated_by, approved_by, approved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             target = VALUES(target),
             actual = IF(VALUES(status) <> 'Belum Dinilai' OR data_source NOT IN ('DEMO_COA', 'DEMO_INIT'), VALUES(actual), actual),
             achievement_pct = IF(VALUES(status) <> 'Belum Dinilai' OR data_source NOT IN ('DEMO_COA', 'DEMO_INIT'), VALUES(achievement_pct), achievement_pct),
             status = IF(VALUES(status) <> 'Belum Dinilai' OR data_source NOT IN ('DEMO_COA', 'DEMO_INIT'), VALUES(status), status),
             data_source = IF(VALUES(status) <> 'Belum Dinilai' OR data_source NOT IN ('DEMO_COA', 'DEMO_INIT'), VALUES(data_source), data_source),
             evidence_url = IF(VALUES(status) <> 'Belum Dinilai' OR data_source NOT IN ('DEMO_COA', 'DEMO_INIT'), VALUES(evidence_url), evidence_url),
             approval_status = VALUES(approval_status),
             updated_by = VALUES(updated_by),
             approved_by = VALUES(approved_by),
             approved_at = VALUES(approved_at)`,
          [
            objRow.id,
            period,
            mapped.target,
            mapped.actual,
            mapped.achievement_pct,
            mapped.status,
            mapped.data_source,
            mapped.evidence_url,
            mapped.approval_status,
            String(username),
            mapped.approved_by,
            mapped.approved_at,
          ],
        );
        objectivesSynced += 1;
      }
    }

    // Deduplicate & upsert real HEW action plans
    const seenPlanIds = new Set();
    for (const bucket of deptActionResults) {
      for (const ap of bucket.plans) {
        const extPlanId = Number(ap.id);
        if (!extPlanId || seenPlanIds.has(extPlanId)) continue;
        seenPlanIds.add(extPlanId);

        const localObjId = objectiveIdByExternalTargetId.get(Number(ap.target_id)) || null;
        const ownerDept = String(ap.department_code || bucket.deptCode || 'MR').toUpperCase();
        const title = String(ap.title || ap.description || `Action Plan ${extPlanId}`).slice(0, 500);
        const progressPct = Number(ap.progress_percent ?? (String(ap.status).toUpperCase() === 'DONE' ? 100 : 0));
        const dueDate = ap.due_date ? String(ap.due_date).slice(0, 10) : null;

        await conn.query(
          `INSERT INTO hris_action_plans
             (external_action_plan_id, objective_id, period, title, owner_dept, action_category, progress_pct, status, evidence_url, due_date, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             objective_id = VALUES(objective_id),
             period = VALUES(period),
             title = VALUES(title),
             owner_dept = VALUES(owner_dept),
             action_category = VALUES(action_category),
             progress_pct = VALUES(progress_pct),
             status = VALUES(status),
             evidence_url = VALUES(evidence_url),
             due_date = VALUES(due_date)`,
          [
            extPlanId,
            localObjId,
            period,
            title,
            ownerDept,
            ap.action_category || null,
            Number.isFinite(progressPct) ? progressPct : 0,
            mapActionPlanStatus(ap.status),
            ap.evidence_url || null,
            dueDate,
            ap.pic_name || String(username),
          ],
        );
        actionPlansSynced += 1;
      }
    }

    const idempKey = `HEW-MAIN-${targetCycle.id}-${period}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    await conn.query(
      `INSERT INTO sync_logs (direction, domain, period, idempotency_key, status, records_count, message)
       VALUES ('INBOUND_HEW', 'HEW_MAIN', ?, ?, 'SUCCESS', ?, ?)`,
      [
        period,
        idempKey,
        objectivesSynced,
        `Sync HEW API (${targetCycle.name}): ${departments.length} departemen, ${objectivesSynced} sasaran mutu, ${actionPlansSynced} action plan.`,
      ],
    );

    await conn.commit();

    return {
      cycle_id: targetCycle.id,
      cycle_name: targetCycle.name,
      period,
      departments_count: departments.length,
      objectives_synced: objectivesSynced,
      action_plans_synced: actionPlansSynced,
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
