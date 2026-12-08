import { normalizeDepartmentCodeAlias } from './accessScopeService.js';

export const ALLOWED_ADJUSTMENT_TYPES = new Set(['TOP_UP', 'TRANSFER']);
export const ALLOWED_ADJUSTMENT_STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);
export const ALLOWED_REQUEST_URGENCIES = new Set(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export const ALLOWED_REQUEST_STATUSES = new Set([
  'SUBMITTED',
  'REVIEWED',
  'PLANNED',
  'DEFERRED',
  'REJECTED',
]);
export const ALLOWED_REQUEST_CATEGORIES = new Set([
  'OPERASIONAL',
  'MAINTENANCE_MESIN',
  'IT_SISTEM',
  'LEGAL_PERIZINAN',
  'SDM_TRAINING',
  'EVENT_MARKETING',
  'LAINNYA',
]);

export function isValidPeriod(period) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(period || '').trim());
}

export function currentPeriod(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function nextMonthPeriod(now = new Date()) {
  const d = new Date(Date.UTC(now.getFullYear(), now.getMonth() + 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function periodToYearMonth(period) {
  if (!isValidPeriod(period)) return null;
  const [y, m] = String(period).split('-').map(Number);
  return { year: y, month: m };
}

export function dateRangeForYearMonth(year, month = 0) {
  const y = Number(year) || new Date().getFullYear();
  const m = Number(month) || 0;
  if (m >= 1 && m <= 12) {
    const mm = String(m).padStart(2, '0');
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return {
      dateFrom: `${y}-${mm}-01`,
      dateTo: `${y}-${mm}-${String(lastDay).padStart(2, '0')}`,
      period: `${y}-${mm}`,
    };
  }
  return {
    dateFrom: `${y}-01-01`,
    dateTo: `${y}-12-31`,
    period: `${y}-ALL`,
  };
}

export function formatSqlDate(value, fallback = null) {
  if (!value) return fallback;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(value).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return fallback;
}

export function parseJsonSafe(val, fallback = null) {
  if (val === null || val === undefined || val === '') return fallback;
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

export function generateRequestNo(prefix, period, seq = 1) {
  const ym = String(period || currentPeriod()).replace('-', '').slice(0, 6);
  const tail = String(Math.max(1, Number(seq) || 1)).padStart(4, '0');
  return `${prefix}-${ym}-${tail}`;
}

export function normalizeOwnerDeptList(raw) {
  const arr = Array.isArray(raw) ? raw : parseJsonSafe(raw, []);
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    const code = normalizeDepartmentCodeAlias(
      typeof item === 'object' ? item?.code || item?.dept_code || item?.department_code : item,
      typeof item === 'object' ? item?.name || item?.department_name : '',
    );
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

/**
 * Mengekstrak proyeksi bulanan (1..12) dari akun pada /finance-budget/pnl/sales atau /costs.
 */
export function extractAccountMonthlyProjection(account) {
  const result = new Array(12).fill(0);
  if (!account || typeof account !== 'object') return result;

  if (Array.isArray(account.projected_months) && account.projected_months.length) {
    account.projected_months.forEach((v, idx) => {
      if (idx < 12) {
        result[idx] = Number(typeof v === 'object' ? v?.amount ?? v?.value ?? 0 : v) || 0;
      }
    });
    return result;
  }

  if (Array.isArray(account.months) && account.months.length) {
    account.months.forEach((m, idx) => {
      if (typeof m === 'object' && m !== null) {
        const monthIndex = Number(m.month) >= 1 && Number(m.month) <= 12 ? Number(m.month) - 1 : idx;
        if (monthIndex >= 0 && monthIndex < 12) {
          result[monthIndex] = Number(m.amount ?? m.budget ?? m.value ?? 0) || 0;
        }
      } else if (idx < 12) {
        result[idx] = Number(m) || 0;
      }
    });
    return result;
  }

  const annual = Number(account.annual_total ?? account.annual_amount ?? account.budget ?? 0) || 0;
  if (annual > 0) {
    const monthly = annual / 12;
    for (let i = 0; i < 12; i += 1) result[i] = monthly;
  }
  return result;
}

export function sumProjectionForMonth(monthlyArr, month = 0) {
  const arr = Array.isArray(monthlyArr) ? monthlyArr : [];
  const m = Number(month) || 0;
  if (m >= 1 && m <= 12) {
    return Number(arr[m - 1] || 0);
  }
  return arr.reduce((acc, v) => acc + (Number(v) || 0), 0);
}

/**
 * Menentukan daftar kepemilikan departemen & porsi (%) untuk satu akun CoA.
 * Prioritas:
 * 1. Alokasi resmi dari /finance-budget/pnl/costs (allocations[])
 * 2. Fallback owner_depts_json dari tabel coa_master lokal (dibagi rata)
 */
export function resolveAccountAllocations(account, coaMasterRow = null) {
  const rawAllocs = Array.isArray(account?.allocations) ? account.allocations : [];
  if (rawAllocs.length > 0) {
    const mapped = [];
    for (const a of rawAllocs) {
      const code = normalizeDepartmentCodeAlias(
        a.department_code || a.dept_code || a.code,
        a.department_name || a.dept_name || a.name,
      );
      if (!code) continue;
      const pct = Number(a.allocation_percent ?? a.percent ?? 0);
      if (pct <= 0) continue;
      mapped.push({
        dept_code: code,
        dept_name: String(a.department_name || a.name || code),
        allocation_percent: pct,
        source: 'PNL_ALLOCATION',
      });
    }
    if (mapped.length > 0) return mapped;
  }

  const owners = normalizeOwnerDeptList(coaMasterRow?.owner_depts_json);
  if (owners.length > 0) {
    const pct = Number((100 / owners.length).toFixed(4));
    return owners.map((code) => ({
      dept_code: code,
      dept_name: code,
      allocation_percent: pct,
      source: 'COA_MASTER',
    }));
  }

  return [];
}

/**
 * Agregasi dampak Top Up (+target) dan Alih Budget (-source, +target) yang berstatus APPROVED.
 */
export function computeApprovedAdjustmentImpact(adjustments = [], { deptCode = null, year, month = 0 } = {}) {
  const map = new Map();
  const ensure = (coaCode) => {
    const key = String(coaCode || '').trim();
    if (!map.has(key)) {
      map.set(key, { topup_in: 0, transfer_in: 0, transfer_out: 0, count: 0 });
    }
    return map.get(key);
  };

  const targetDept = deptCode ? normalizeDepartmentCodeAlias(deptCode) : null;
  const targetYear = Number(year);
  const targetMonth = Number(month) || 0;

  for (const adj of adjustments) {
    if (!adj || String(adj.status || '').toUpperCase() !== 'APPROVED') continue;
    if (targetYear && Number(adj.fiscal_year) !== targetYear) continue;
    if (targetMonth >= 1 && targetMonth <= 12) {
      const ym = periodToYearMonth(adj.period);
      if (!ym || ym.month !== targetMonth) continue;
    }
    if (targetDept) {
      const adjDept = normalizeDepartmentCodeAlias(adj.dept_code);
      if (adjDept !== targetDept) continue;
    }

    const amount = Number(adj.amount_idr || 0);
    if (!Number.isFinite(amount) || amount <= 0) continue;

    const type = String(adj.adjustment_type || '').toUpperCase();
    if (type === 'TOP_UP') {
      const target = ensure(adj.target_coa_code);
      target.topup_in += amount;
      target.count += 1;
    } else if (type === 'TRANSFER') {
      if (adj.source_coa_code) {
        const src = ensure(adj.source_coa_code);
        src.transfer_out += amount;
        src.count += 1;
      }
      const tgt = ensure(adj.target_coa_code);
      tgt.transfer_in += amount;
      tgt.count += 1;
    }
  }

  return map;
}

export function classifyAccountType(coaCode = '', sectionOrCategory = '') {
  const code = String(coaCode || '').trim();
  const cat = String(sectionOrCategory || '').toLowerCase();
  if (
    cat.includes('sales') ||
    cat.includes('revenue') ||
    cat.includes('pendapatan') ||
    cat.includes('income') ||
    code.startsWith('4') ||
    code.startsWith('8')
  ) {
    return { is_cost: false, account_type: 'REVENUE' };
  }
  if (cat.includes('hpp') || cat.includes('cogs') || cat.includes('cost_of_revenue') || code.startsWith('5')) {
    return { is_cost: true, account_type: 'COGS' };
  }
  return { is_cost: true, account_type: 'OPEX' };
}

/**
 * Menghitung baris Perbandingan LK Proyeksi vs Actual dengan penyesuaian Top Up & Alih Budget.
 */
export function buildLkComparisonRows({
  accounts = [],
  actualByCoa = new Map(),
  adjustmentImpact = new Map(),
  month = 0,
  deptCode = null,
}) {
  const normalizedDept = deptCode ? normalizeDepartmentCodeAlias(deptCode) : null;
  const rows = [];

  for (const acc of accounts) {
    const coaCode = String(acc.coa_code || acc.account_code || '').trim();
    if (!coaCode) continue;

    const allocs = Array.isArray(acc.allocations) ? acc.allocations : [];
    let shareRatio = 1;
    let ownerDepts = allocs.map((a) => a.dept_code);

    if (normalizedDept) {
      const hit = allocs.find((a) => a.dept_code === normalizedDept);
      if (!hit) continue;
      shareRatio = Math.max(0, Math.min(1, Number(hit.allocation_percent || 100) / 100));
    }

    const baseFull = sumProjectionForMonth(acc.monthly_projection, month);
    const baseProjection = Number((baseFull * shareRatio).toFixed(2));

    const adj = adjustmentImpact.get(coaCode) || { topup_in: 0, transfer_in: 0, transfer_out: 0, count: 0 };
    const topupIn = Number(adj.topup_in || 0);
    const transferIn = Number(adj.transfer_in || 0);
    const transferOut = Number(adj.transfer_out || 0);
    const netAdjustment = Number((topupIn + transferIn - transferOut).toFixed(2));
    const effectiveProjection = Number((baseProjection + netAdjustment).toFixed(2));

    const actualFull = Number(actualByCoa.get(coaCode) ?? 0);
    const actualAmount = Number((actualFull * shareRatio).toFixed(2));

    const { is_cost, account_type } = classifyAccountType(coaCode, acc.account_group || acc.section);
    // For costs: positive variance = under budget (hemat / favorable). For revenue: positive variance = above target (favorable).
    const varianceIdr = is_cost
      ? Number((effectiveProjection - actualAmount).toFixed(2))
      : Number((actualAmount - effectiveProjection).toFixed(2));
    const utilizationPct =
      effectiveProjection > 0
        ? Number(((actualAmount / effectiveProjection) * 100).toFixed(1))
        : actualAmount > 0
          ? 100
          : 0;

    let status = 'NO_DATA';
    if (effectiveProjection > 0 || actualAmount > 0) {
      if (is_cost) {
        if (actualAmount > effectiveProjection && effectiveProjection > 0) status = 'OVER_BUDGET';
        else if (utilizationPct >= 85) status = 'WARNING';
        else status = 'FAVORABLE';
      } else {
        status = actualAmount >= effectiveProjection ? 'FAVORABLE' : 'BELOW_TARGET';
      }
    }

    rows.push({
      coa_code: coaCode,
      coa_name: acc.coa_name || acc.account_name || coaCode,
      account_group: acc.account_group || acc.section || (is_cost ? 'Beban Operasional' : 'Pendapatan'),
      account_type,
      is_cost,
      owner_depts: ownerDepts,
      allocation_percent: Number((shareRatio * 100).toFixed(1)),
      base_projection: baseProjection,
      topup_in: topupIn,
      transfer_in: transferIn,
      transfer_out: transferOut,
      net_adjustment: netAdjustment,
      effective_projection: effectiveProjection,
      actual_amount: actualAmount,
      variance_idr: varianceIdr,
      utilization_pct: utilizationPct,
      status,
    });
  }

  rows.sort((a, b) => a.coa_code.localeCompare(b.coa_code));

  const totals = rows.reduce(
    (acc, r) => {
      if (r.is_cost) {
        acc.cost_base_projection += r.base_projection;
        acc.cost_net_adjustment += r.net_adjustment;
        acc.cost_effective_projection += r.effective_projection;
        acc.cost_actual += r.actual_amount;
      } else {
        acc.revenue_projection += r.effective_projection;
        acc.revenue_actual += r.actual_amount;
      }
      acc.topup_total += r.topup_in;
      acc.transfer_total += r.transfer_in;
      if (r.status === 'OVER_BUDGET') acc.over_budget_count += 1;
      if (r.status === 'WARNING') acc.warning_count += 1;
      return acc;
    },
    {
      revenue_projection: 0,
      revenue_actual: 0,
      cost_base_projection: 0,
      cost_net_adjustment: 0,
      cost_effective_projection: 0,
      cost_actual: 0,
      topup_total: 0,
      transfer_total: 0,
      over_budget_count: 0,
      warning_count: 0,
    },
  );

  const costVarianceIdr = Number((totals.cost_effective_projection - totals.cost_actual).toFixed(2));
  const costUtilizationPct =
    totals.cost_effective_projection > 0
      ? Number(((totals.cost_actual / totals.cost_effective_projection) * 100).toFixed(1))
      : 0;
  const netProfitProjection = Number((totals.revenue_projection - totals.cost_effective_projection).toFixed(2));
  const netProfitActual = Number((totals.revenue_actual - totals.cost_actual).toFixed(2));

  return {
    rows,
    summary: {
      ...totals,
      cost_variance_idr: costVarianceIdr,
      cost_utilization_pct: costUtilizationPct,
      net_profit_projection: netProfitProjection,
      net_profit_actual: netProfitActual,
      net_profit_variance: Number((netProfitActual - netProfitProjection).toFixed(2)),
      account_count: rows.length,
    },
  };
}

/**
 * Validasi ketat aturan Alih Budget:
 * - Hanya boleh antar akun CoA di departemen yang sama (tidak lintas departemen)
 * - Akun sumber dan akun tujuan wajib berbeda
 * - Nominal wajib > 0
 */
export function validateSameDepartmentTransfer({
  requesterDeptCode,
  requestedDeptCode = null,
  sourceCoaCode,
  targetCoaCode,
  amountIdr,
  allowedDeptCoaCodes = null,
}) {
  const reqDept = normalizeDepartmentCodeAlias(requesterDeptCode);
  if (!reqDept || reqDept === '__UNASSIGNED__') {
    return { ok: false, message: 'Departemen pengguna belum terpetakan. Hubungi admin.' };
  }

  if (requestedDeptCode) {
    const targetDept = normalizeDepartmentCodeAlias(requestedDeptCode);
    if (targetDept && targetDept !== reqDept) {
      return {
        ok: false,
        message: 'Alih budget lintas departemen tidak diizinkan. Hanya boleh antar akun di departemen sendiri.',
      };
    }
  }

  const src = String(sourceCoaCode || '').trim();
  const tgt = String(targetCoaCode || '').trim();
  if (!src || !tgt) {
    return { ok: false, message: 'Akun CoA asal dan akun CoA tujuan wajib dipilih.' };
  }
  if (src === tgt) {
    return { ok: false, message: 'Akun CoA asal dan akun CoA tujuan tidak boleh sama.' };
  }

  const amount = Number(amountIdr);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, message: 'Nominal alih budget harus lebih besar dari 0.' };
  }

  if (allowedDeptCoaCodes instanceof Set && allowedDeptCoaCodes.size > 0) {
    if (!allowedDeptCoaCodes.has(src)) {
      return {
        ok: false,
        message: `Akun asal (${src}) bukan bagian dari akun budget departemen ${reqDept}. Alih budget lintas departemen tidak diizinkan.`,
      };
    }
    if (!allowedDeptCoaCodes.has(tgt)) {
      return {
        ok: false,
        message: `Akun tujuan (${tgt}) bukan bagian dari akun budget departemen ${reqDept}. Alih budget lintas departemen tidak diizinkan.`,
      };
    }
  }

  return { ok: true, dept_code: reqDept, source_coa_code: src, target_coa_code: tgt, amount_idr: amount };
}
