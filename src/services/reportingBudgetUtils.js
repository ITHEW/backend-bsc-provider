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
 * 1. Alokasi resmi dari /finance-budget/pnl/costs (department_allocations[] / allocations[])
 * 2. Fallback owner_depts_json dari tabel coa_master lokal (hanya jika allowMasterFallback = true)
 */
export function resolveAccountAllocations(
  account,
  coaMasterRow = null,
  { allowMasterFallback = true } = {},
) {
  const rawAllocs = Array.isArray(account?.department_allocations)
    ? account.department_allocations
    : Array.isArray(account?.allocations)
      ? account.allocations
      : [];
  if (rawAllocs.length > 0) {
    const mapped = [];
    for (const a of rawAllocs) {
      const code = normalizeDepartmentCodeAlias(
        a.department_code || a.dept_code || a.code,
        a.department_name || a.dept_name || a.name,
      );
      if (!code) continue;
      const pct = Number(a.allocation_percent ?? a.percent ?? 0);
      const monthlyValues =
        Array.isArray(a.monthly_values) && a.monthly_values.length === 12
          ? a.monthly_values.map((v) => Math.round(Number(v) || 0))
          : null;
      const annualAmount =
        a.annual_amount !== undefined && a.annual_amount !== null && Number.isFinite(Number(a.annual_amount))
          ? Math.round(Number(a.annual_amount))
          : null;
      const hasNominal =
        (annualAmount !== null && annualAmount > 0) ||
        (Array.isArray(monthlyValues) && monthlyValues.some((v) => v > 0));
      if (pct <= 0 && !hasNominal) continue;
      mapped.push({
        dept_code: code,
        dept_name: String(a.department_name || a.name || code),
        allocation_mode: String(a.allocation_mode || 'PERCENT').toUpperCase(),
        allocation_percent: pct,
        monthly_values: monthlyValues,
        annual_amount: annualAmount,
        source: 'PNL_ALLOCATION',
      });
    }
    if (mapped.length > 0) return mapped;
  }

  if (!allowMasterFallback) {
    return [];
  }

  const owners = normalizeOwnerDeptList(coaMasterRow?.owner_depts_json);
  if (owners.length > 0) {
    const pct = Number((100 / owners.length).toFixed(4));
    return owners.map((code) => ({
      dept_code: code,
      dept_name: code,
      allocation_percent: pct,
      monthly_values: null,
      annual_amount: null,
      source: 'COA_MASTER',
    }));
  }

  return [];
}

export function resolveBudgetPeriodStatus(workflow, month = 0) {
  const m = Number(month) || 0;
  const wf = workflow && typeof workflow === 'object' ? workflow : null;
  const monthsList = Array.isArray(wf?.months) ? wf.months : null;
  const isLegacyFinal = !monthsList && String(wf?.status || '').toUpperCase() === 'FINAL';

  const finalizedMonths = monthsList
    ? monthsList
        .filter((item) => String(item?.status || '').toUpperCase() === 'FINAL')
        .map((item) => Number(item.month))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 12)
        .sort((a, b) => a - b)
    : Array.isArray(wf?.finalized_months)
      ? wf.finalized_months.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 12).sort((a, b) => a - b)
      : isLegacyFinal
        ? Array.from({ length: 12 }, (_, idx) => idx + 1)
        : [];

  const finalizedCount = finalizedMonths.length;
  const finalizedSet = new Set(finalizedMonths);

  if (m >= 1 && m <= 12) {
    const entry = monthsList ? monthsList.find((item) => Number(item.month) === m) : null;
    const isFinal = finalizedSet.has(m);
    return {
      status: isFinal ? 'FINAL' : 'DRAFT',
      label: isFinal ? 'Final' : 'Draft',
      month: m,
      finalized_count: finalizedCount,
      total_months: 12,
      finalized_months: finalizedMonths,
      finalized_at: isFinal ? (entry?.finalized_at || wf?.finalized_at || null) : null,
      finalized_by: isFinal ? (entry?.finalized_by || wf?.finalized_by || null) : null,
    };
  }

  if (finalizedCount >= 12) {
    return {
      status: 'FINAL',
      label: 'Final (12/12 Bulan)',
      month: 0,
      finalized_count: 12,
      total_months: 12,
      finalized_months: finalizedMonths,
      finalized_at: wf?.finalized_at || null,
      finalized_by: wf?.finalized_by || null,
    };
  }

  if (finalizedCount > 0) {
    return {
      status: 'PARTIAL',
      label: `Draft (${finalizedCount}/12 Bulan Final)`,
      month: 0,
      finalized_count: finalizedCount,
      total_months: 12,
      finalized_months: finalizedMonths,
      finalized_at: wf?.finalized_at || null,
      finalized_by: wf?.finalized_by || null,
    };
  }

  return {
    status: 'DRAFT',
    label: 'Draft',
    month: 0,
    finalized_count: 0,
    total_months: 12,
    finalized_months: [],
    finalized_at: null,
    finalized_by: null,
  };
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
  const cat = String(sectionOrCategory || '').trim().toLowerCase();

  // 1. Cek HPP / Cost of Revenue DULU sebelum 'revenue' (karena 'cost_of_revenue' mengandung substring 'revenue'!)
  if (
    cat.includes('cost_of_revenue') ||
    cat.includes('cost of revenue') ||
    cat.includes('costs of revenue') ||
    cat.includes('hpp') ||
    cat.includes('cogs') ||
    code.startsWith('5')
  ) {
    return { is_cost: true, account_type: 'COGS' };
  }

  // 2. Cek Beban Operasional / Beban Lain-lain / Depresiasi (termasuk 42xxxxxx seperti Biaya Pengiriman Lewat Darat)
  if (
    cat.includes('operating_expense') ||
    cat.includes('operating expense') ||
    cat.includes('other_expense') ||
    cat.includes('other expense') ||
    cat.includes('depreciation') ||
    cat.includes('expense') ||
    cat.includes('beban') ||
    cat.includes('biaya') ||
    code.startsWith('6') ||
    code.startsWith('7') ||
    code.startsWith('9') ||
    code.startsWith('42')
  ) {
    return { is_cost: true, account_type: 'OPEX' };
  }

  // 3. Pendapatan / Revenue / Other Income (41xxxxxx, 8xxxxxxx)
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

  return { is_cost: true, account_type: 'OPEX' };
}

/**
 * Mengekstrak tahun & bulan dari baris /accounting/ledger-summary berdasarkan ACCOUNTING DATE (account.move.date).
 * Prioritas: accountingDateOverride -> row.accounting_date -> row.date (Odoo Accounting Date).
 * TIDAK menggunakan invoice_date / bill_date (Bill Date).
 * Fallback terakhir: pola BILL/YYYY/MM/... jika tidak ada tanggal akuntansi sama sekali.
 */
export function extractLedgerRowYearMonth(row, accountingDateOverride = '') {
  if (!row || typeof row !== 'object') return null;
  const dateCandidates = [accountingDateOverride, row.accounting_date, row.date];
  for (const raw of dateCandidates) {
    const str = String(raw || '').trim();
    const match = str.match(/^(\d{4})-(\d{2})/);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      if (year >= 2000 && month >= 1 && month <= 12) {
        return { year, month };
      }
    }
  }

  const refCandidates = [row.bill_number, row.move_name, row.name];
  for (const raw of refCandidates) {
    const str = String(raw || '').trim();
    const slashMatch = str.match(/(?:^|[^0-9])(20\d{2})\/(0[1-9]|1[0-2])(?:\/|$)/);
    if (slashMatch) {
      return { year: Number(slashMatch[1]), month: Number(slashMatch[2]) };
    }
    const dashMatch = str.match(/(?:^|[^0-9])(20\d{2})-(0[1-9]|1[0-2])(?:-|$)/);
    if (dashMatch) {
      return { year: Number(dashMatch[1]), month: Number(dashMatch[2]) };
    }
  }

  return null;
}

function many2oneText(val) {
  if (Array.isArray(val)) return String(val[1] || val[0] || '').trim();
  return String(val || '').trim();
}

/**
 * Mengekstrak nama departemen mentah (Analytic Account Odoo) dari baris /accounting/ledger-summary,
 * mis. "Supply Chain Dept / Biaya Pengiriman Lewat Darat" -> "Supply Chain Dept".
 */
export function extractLedgerRawDepartmentName(row) {
  if (!row || typeof row !== 'object') return '';
  const rawDept = String(
    row.department_name ||
      row.department ||
      row.analytic_account_name ||
      row.analytic_name ||
      '',
  ).trim();
  if (!rawDept) return '';

  const accountName = String(row.account_name || row.account || '').trim();
  let deptOnly = rawDept;
  if (accountName) {
    const suffix = ` / ${accountName}`;
    if (deptOnly.endsWith(suffix)) {
      deptOnly = deptOnly.slice(0, -suffix.length).trim();
    }
  }
  if (deptOnly.includes(' / ')) {
    deptOnly = deptOnly.split(' / ')[0].trim();
  }
  return deptOnly;
}

/**
 * Mengekstrak kode departemen kanonik dari baris /accounting/ledger-summary
 * (Analytic Distribution Odoo, mis. "Quality Research & Development Dept / Biaya Pengiriman").
 */
export function extractLedgerDepartmentCode(row) {
  const deptOnly = extractLedgerRawDepartmentName(row);
  if (!deptOnly || deptOnly.toLowerCase() === 'tanpa departemen') {
    return '__UNMAPPED__';
  }
  return normalizeDepartmentCodeAlias(deptOnly, deptOnly) || '__UNMAPPED__';
}

function cleanProductOrLabel(candidate, billNumber = '') {
  const text = String(candidate || '').trim();
  if (!text || text === '-' || text === '—') return '';
  if (billNumber && text.toUpperCase() === String(billNumber).trim().toUpperCase()) return '';
  return text;
}

/**
 * Mengelompokkan baris realisasi Odoo (/accounting/ledger-summary) secara riil per departemen -> per CoA
 * beserta histori transaksi (BILL / Reference) berdasarkan Accounting Date (account.move.date),
 * tanpa pembagian rata-rata (pro-rata) dan dibulatkan ke Rupiah bulat.
 */
export function aggregateLedgerByDepartment(
  ledgerPayload,
  {
    year = 0,
    month = 0,
    accountingDateByBillId = null,
    accountingDateByBillNumber = null,
    billMetaById = null,
    billMetaByNumber = null,
  } = {},
) {
  let rawRows = [];
  if (Array.isArray(ledgerPayload?.data?.rows)) rawRows = ledgerPayload.data.rows;
  else if (Array.isArray(ledgerPayload?.data)) rawRows = ledgerPayload.data;
  else if (Array.isArray(ledgerPayload?.rows)) rawRows = ledgerPayload.rows;
  else if (Array.isArray(ledgerPayload)) rawRows = ledgerPayload;

  const targetYear = Number(year) || 0;
  const targetMonth = Number(month) || 0;
  const byDept = new Map();

  for (const row of rawRows) {
    if (!row || typeof row !== 'object') continue;
    const billId = Number(row.bill_id || row.move_id || 0) || null;
    const billNumber = String(row.bill_number || row.move_name || row.name || '-').trim() || '-';

    const billMeta =
      (billId && billMetaById instanceof Map ? billMetaById.get(billId) : null) ||
      (billNumber !== '-' && billMetaByNumber instanceof Map ? billMetaByNumber.get(billNumber) : null) ||
      null;

    // Gunakan Accounting Date (account.move.date), BUKAN invoice_date / bill_date
    const enrichedDate =
      billMeta?.date ||
      (billId && accountingDateByBillId instanceof Map ? accountingDateByBillId.get(billId) : '') ||
      (billNumber !== '-' && accountingDateByBillNumber instanceof Map
        ? accountingDateByBillNumber.get(billNumber)
        : '') ||
      '';
    const rawAccountingDate = String(row.accounting_date || row.date || enrichedDate || '').trim();
    const ym = extractLedgerRowYearMonth(row, rawAccountingDate);
    if (targetYear && ym && ym.year !== targetYear) continue;
    if (targetMonth >= 1 && targetMonth <= 12) {
      if (!ym || ym.month !== targetMonth) continue;
    }

    const rawDeptName = extractLedgerRawDepartmentName(row);
    const deptCode = extractLedgerDepartmentCode(row);
    const coaCode = String(row.account_code || row.code || '').trim();
    if (!coaCode) continue;

    const amount = Number(row.subtotal ?? row.amount ?? row.balance ?? row.amount_total ?? 0);
    if (!Number.isFinite(amount)) continue;

    const coaName = String(row.account_name || row.account || coaCode).trim();
    const productCandidate =
      cleanProductOrLabel(row.product_name, billNumber) ||
      cleanProductOrLabel(many2oneText(row.product_id), billNumber) ||
      cleanProductOrLabel(row.product, billNumber) ||
      cleanProductOrLabel(row.label, billNumber) ||
      cleanProductOrLabel(row.line_name, billNumber) ||
      cleanProductOrLabel(row.description, billNumber);
    const vendorName = String(
      row.partner_name || row.vendor_name || billMeta?.partner_name || '',
    ).trim();
    const reference = String(row.reference || billMeta?.reference || '').trim();
    const description = productCandidate || reference || billNumber;

    if (!byDept.has(deptCode)) {
      byDept.set(deptCode, new Map());
    }
    const coaMap = byDept.get(deptCode);
    if (!coaMap.has(coaCode)) {
      coaMap.set(coaCode, {
        coa_code: coaCode,
        coa_name: coaName,
        total_amount: 0,
        transaction_count: 0,
        raw_dept_names: [],
        lines: [],
      });
    }
    const entry = coaMap.get(coaCode);
    if (rawDeptName && !entry.raw_dept_names.includes(rawDeptName)) {
      entry.raw_dept_names.push(rawDeptName);
    }
    const roundedAmount = Math.round(amount);
    entry.total_amount = Math.round(entry.total_amount + roundedAmount);
    entry.transaction_count += 1;
    entry.lines.push({
      date: rawAccountingDate || (ym ? `${ym.year}-${String(ym.month).padStart(2, '0')}` : '-'),
      accounting_date: rawAccountingDate || null,
      bill_id: billId,
      bill_number: billNumber,
      product_name: productCandidate || '',
      description: description || billNumber,
      vendor_name: vendorName || '',
      reference: reference || '',
      raw_dept_name: rawDeptName || '',
      amount: roundedAmount,
    });
  }

  for (const coaMap of byDept.values()) {
    for (const entry of coaMap.values()) {
      entry.lines.sort((a, b) =>
        String(b.date || '').localeCompare(String(a.date || '')) ||
        String(b.bill_number || '').localeCompare(String(a.bill_number || '')),
      );
    }
  }

  return byDept;
}

/**
 * Memperkaya daftar transaksi CoA dengan Product / Label asli Odoo (account.move.line product_id / label)
 * dari /odoo/api/accounts/budget-usage/department-lines dan/atau detail /accounting/ledger/:bill_id.
 */
export function enrichTransactionsWithOdooLines(
  transactions = [],
  { deptLines = [], billDetailsById = new Map(), coaCode = '' } = {},
) {
  const targetCoa = String(coaCode || '').trim();

  // Indeks kandidat dari department-lines berdasarkan bill_id & bill_number
  const deptLinePoolById = new Map();
  const deptLinePoolByNum = new Map();
  for (const line of Array.isArray(deptLines) ? deptLines : []) {
    const accLabel = many2oneText(line?.account_id) || String(line?.account_code || '').trim();
    const accCode = accLabel.match(/^([A-Z0-9._-]+)/i)?.[1] || String(line?.account_code || '').trim();
    if (targetCoa && accCode && accCode !== targetCoa) continue;

    const moveId = Array.isArray(line?.move_id) ? Number(line.move_id[0]) : Number(line?.bill_id || 0);
    const moveNum = Array.isArray(line?.move_id)
      ? String(line.move_id[1] || '').trim()
      : String(line?.bill_number || line?.move_name || '').trim();
    const productLabel =
      cleanProductOrLabel(many2oneText(line?.product_id), moveNum) ||
      cleanProductOrLabel(line?.product_name, moveNum) ||
      cleanProductOrLabel(line?.description, moveNum) ||
      cleanProductOrLabel(line?.label, moveNum) ||
      cleanProductOrLabel(line?.name, moveNum);
    if (!productLabel) continue;

    const item = {
      product_name: productLabel,
      vendor_name: many2oneText(line?.partner_id) || String(line?.partner_name || '').trim(),
      amount: Math.round(Number(line?.allocated_amount ?? line?.subtotal ?? line?.amount ?? line?.balance ?? 0)),
      used: false,
    };
    if (moveId > 0) {
      if (!deptLinePoolById.has(moveId)) deptLinePoolById.set(moveId, []);
      deptLinePoolById.get(moveId).push(item);
    }
    if (moveNum) {
      if (!deptLinePoolByNum.has(moveNum)) deptLinePoolByNum.set(moveNum, []);
      deptLinePoolByNum.get(moveNum).push(item);
    }
  }

  // Indeks kandidat dari /accounting/ledger/:bill_id
  const detailLinePoolById = new Map();
  if (billDetailsById instanceof Map) {
    for (const [billId, detail] of billDetailsById.entries()) {
      const billNum = String(detail?.bill_number || '').trim();
      const lines = Array.isArray(detail?.lines) ? detail.lines : [];
      const matching = [];
      for (const l of lines) {
        const lCode = String(l?.account_code || '').trim();
        if (targetCoa && lCode && lCode !== targetCoa) continue;
        const prod =
          cleanProductOrLabel(l?.product_name, billNum) ||
          cleanProductOrLabel(many2oneText(l?.product_id), billNum) ||
          cleanProductOrLabel(l?.label, billNum) ||
          cleanProductOrLabel(l?.name, billNum);
        if (!prod) continue;
        matching.push({
          product_name: prod,
          vendor_name: String(detail?.partner_name || '').trim(),
          date: String(detail?.date || '').trim(),
          amount: Math.round(Math.abs(Number(l?.balance ?? l?.debit ?? l?.subtotal ?? 0))),
          used: false,
        });
      }
      detailLinePoolById.set(Number(billId), {
        partner_name: String(detail?.partner_name || '').trim(),
        date: String(detail?.date || '').trim(),
        reference: String(detail?.reference || '').trim(),
        lines: matching,
      });
    }
  }

  function resolvePoolMatch(pool, txAmount, isSingleRowForBill) {
    if (!Array.isArray(pool) || !pool.length) return null;
    const exactUnused = pool.find(
      (item) => !item.used && Math.abs(Math.abs(item.amount) - Math.abs(txAmount)) <= 2,
    );
    if (exactUnused) {
      exactUnused.used = true;
      return {
        product_name: exactUnused.product_name,
        vendor_name: exactUnused.vendor_name || '',
        line_items: [],
      };
    }

    // Jika 1 baris transaksi ledger-summary merupakan gabungan beberapa baris item pada bill + CoA yang sama
    if (isSingleRowForBill && pool.length > 1) {
      const unusedPool = pool.filter((item) => !item.used);
      if (unusedPool.length > 1) {
        const sumPool = unusedPool.reduce((sum, item) => sum + Math.abs(Number(item.amount || 0)), 0);
        if (Math.abs(sumPool - Math.abs(txAmount)) <= Math.max(5, unusedPool.length * 2)) {
          for (const item of unusedPool) item.used = true;
          return {
            product_name: `${unusedPool[0].product_name} (+${unusedPool.length - 1} item lainnya)`,
            vendor_name: unusedPool[0].vendor_name || '',
            line_items: unusedPool.map((item) => ({
              product_name: item.product_name,
              amount: item.amount,
            })),
          };
        }
      }
    }

    const anyUnused = pool.find((item) => !item.used);
    if (anyUnused) {
      anyUnused.used = true;
      return {
        product_name: anyUnused.product_name,
        vendor_name: anyUnused.vendor_name || '',
        line_items: [],
      };
    }
    return {
      product_name: pool[0].product_name,
      vendor_name: pool[0].vendor_name || '',
      line_items: [],
    };
  }

  const txList = Array.isArray(transactions) ? transactions : [];
  const countByBillKey = new Map();
  for (const tx of txList) {
    const key = Number(tx.bill_id || 0) > 0 ? `id:${Number(tx.bill_id)}` : `num:${String(tx.bill_number || '').trim()}`;
    countByBillKey.set(key, (countByBillKey.get(key) || 0) + 1);
  }

  return txList.map((tx) => {
    const existingProd = cleanProductOrLabel(tx.product_name, tx.bill_number);
    let productName = existingProd;
    let lineItems = Array.isArray(tx.line_items) ? tx.line_items : [];
    let vendorName = String(tx.vendor_name || '').trim();
    let date = String(tx.date || '').trim();
    let reference = String(tx.reference || '').trim();

    const billId = Number(tx.bill_id || 0);
    const billNum = String(tx.bill_number || '').trim();
    const txAmount = Number(tx.amount || 0);
    const billKey = billId > 0 ? `id:${billId}` : `num:${billNum}`;
    const isSingleRowForBill = (countByBillKey.get(billKey) || 0) === 1;

    // 1. Coba ambil dari /accounting/ledger/:bill_id (paling presisi: berisi line.label & partner_name)
    const detailEntry = billId > 0 ? detailLinePoolById.get(billId) : null;
    if (detailEntry) {
      if (!vendorName && detailEntry.partner_name) vendorName = detailEntry.partner_name;
      if ((!date || date === '-') && detailEntry.date) date = detailEntry.date;
      if (!reference && detailEntry.reference) reference = detailEntry.reference;
      if (!productName) {
        const hit = resolvePoolMatch(detailEntry.lines, txAmount, isSingleRowForBill);
        if (hit) {
          productName = hit.product_name;
          if (hit.line_items.length > 1) lineItems = hit.line_items;
        }
      }
    }

    // 2. Coba ambil dari /odoo/api/accounts/budget-usage/department-lines
    if (!productName) {
      const pool =
        (billId > 0 ? deptLinePoolById.get(billId) : null) ||
        (billNum ? deptLinePoolByNum.get(billNum) : null);
      const hit = resolvePoolMatch(pool, txAmount, isSingleRowForBill);
      if (hit) {
        productName = hit.product_name;
        if (hit.line_items.length > 1) lineItems = hit.line_items;
        if (!vendorName && hit.vendor_name) vendorName = hit.vendor_name;
      }
    }

    return {
      ...tx,
      date: date || tx.date || '-',
      product_name: productName || '',
      line_items: lineItems,
      vendor_name: vendorName || '',
      reference: reference || '',
      description: productName || reference || tx.description || tx.bill_number || '-',
    };
  });
}

/**
 * Menghitung baris Perbandingan LK Proyeksi vs Actual dengan penyesuaian Top Up & Alih Budget.
 * Jika actualByCoaOverride (Map dari Analytic Distribution Odoo) diberikan, realisasi diambil
 * murni dari transaksi departemen tersebut (tanpa dibagi rata / pro-rata).
 * Seluruh nilai Rupiah dibulatkan ke bilangan bulat (0 desimal).
 */
export function buildLkComparisonRows({
  accounts = [],
  actualByCoa = new Map(),
  actualByCoaOverride = null,
  adjustmentImpact = new Map(),
  month = 0,
  deptCode = null,
}) {
  const normalizedDept = deptCode ? normalizeDepartmentCodeAlias(deptCode) : null;
  const useAnalyticOverride = actualByCoaOverride instanceof Map;
  const rows = [];
  const seenCoaCodes = new Set();

  for (const acc of accounts) {
    const coaCode = String(acc.coa_code || acc.account_code || '').trim();
    if (!coaCode) continue;

    const allocs = Array.isArray(acc.allocations) ? acc.allocations : [];
    let shareRatio = 1;
    let ownerDepts = allocs.map((a) => a.dept_code);
    let matchedAlloc = null;

    const overrideEntry = useAnalyticOverride ? actualByCoaOverride.get(coaCode) || null : null;
    const adj = adjustmentImpact.get(coaCode) || { topup_in: 0, transfer_in: 0, transfer_out: 0, count: 0 };
    const hasAdjustment = Boolean(adj.topup_in || adj.transfer_in || adj.transfer_out);

    if (normalizedDept) {
      matchedAlloc = allocs.find((a) => a.dept_code === normalizedDept) || null;
      if (!matchedAlloc && !overrideEntry && !hasAdjustment) continue;
      shareRatio = matchedAlloc
        ? Math.max(0, Math.min(1, Number(matchedAlloc.allocation_percent || 100) / 100))
        : 0;
    }

    seenCoaCodes.add(coaCode);

    const baseFull = sumProjectionForMonth(acc.monthly_projection, month);
    const baseProjection =
      matchedAlloc && Array.isArray(matchedAlloc.monthly_values) && matchedAlloc.monthly_values.length === 12
        ? Math.round(sumProjectionForMonth(matchedAlloc.monthly_values, month))
        : Math.round(baseFull * shareRatio);

    const topupIn = Math.round(Number(adj.topup_in || 0));
    const transferIn = Math.round(Number(adj.transfer_in || 0));
    const transferOut = Math.round(Number(adj.transfer_out || 0));
    const netAdjustment = Math.round(topupIn + transferIn - transferOut);
    const effectiveProjection = Math.round(baseProjection + netAdjustment);

    let actualAmount = 0;
    let transactionCount = 0;
    let transactions = [];
    if (useAnalyticOverride) {
      actualAmount = Math.round(Number(overrideEntry?.total_amount || 0));
      transactionCount = Number(overrideEntry?.transaction_count || 0);
      transactions = Array.isArray(overrideEntry?.lines) ? overrideEntry.lines : [];
    } else {
      const actualFull = Number(actualByCoa.get(coaCode) ?? 0);
      actualAmount = Math.round(actualFull * shareRatio);
    }

    const { is_cost, account_type } = classifyAccountType(coaCode, acc.account_group || acc.section);
    // For costs: positive variance = under budget (hemat / favorable). For revenue: positive variance = above target (favorable).
    const varianceIdr = is_cost
      ? Math.round(effectiveProjection - actualAmount)
      : Math.round(actualAmount - effectiveProjection);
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
        else if (effectiveProjection <= 0 && actualAmount > 0) status = 'OVER_BUDGET';
        else if (utilizationPct >= 85) status = 'WARNING';
        else status = 'FAVORABLE';
      } else {
        status = actualAmount >= effectiveProjection ? 'FAVORABLE' : 'BELOW_TARGET';
      }
    }

    rows.push({
      coa_code: coaCode,
      coa_name: acc.coa_name || acc.account_name || overrideEntry?.coa_name || coaCode,
      account_group: acc.account_group || acc.section || (is_cost ? 'Beban Operasional' : 'Pendapatan'),
      account_type,
      is_cost,
      owner_depts: ownerDepts,
      allocation_percent: Number((shareRatio * 100).toFixed(1)),
      has_budget_allocation: Boolean(matchedAlloc && (baseProjection > 0 || matchedAlloc.allocation_percent > 0)),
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
      transaction_count: transactionCount,
      transactions,
    });
  }

  // Include CoAs that exist in Analytic Distribution ledger for this dept even if absent from PnL/coa_master
  if (useAnalyticOverride) {
    for (const [coaCode, overrideEntry] of actualByCoaOverride.entries()) {
      if (seenCoaCodes.has(coaCode)) continue;
      const adj = adjustmentImpact.get(coaCode) || { topup_in: 0, transfer_in: 0, transfer_out: 0, count: 0 };
      const topupIn = Math.round(Number(adj.topup_in || 0));
      const transferIn = Math.round(Number(adj.transfer_in || 0));
      const transferOut = Math.round(Number(adj.transfer_out || 0));
      const netAdjustment = Math.round(topupIn + transferIn - transferOut);
      const effectiveProjection = netAdjustment;
      const actualAmount = Math.round(Number(overrideEntry?.total_amount || 0));
      const { is_cost, account_type } = classifyAccountType(coaCode, '');
      const varianceIdr = is_cost
        ? Math.round(effectiveProjection - actualAmount)
        : Math.round(actualAmount - effectiveProjection);
      const utilizationPct =
        effectiveProjection > 0
          ? Number(((actualAmount / effectiveProjection) * 100).toFixed(1))
          : actualAmount > 0
            ? 100
            : 0;
      let status = 'NO_DATA';
      if (effectiveProjection > 0 || actualAmount > 0) {
        if (is_cost) {
          if (actualAmount > effectiveProjection) status = 'OVER_BUDGET';
          else if (utilizationPct >= 85) status = 'WARNING';
          else status = 'FAVORABLE';
        } else {
          status = actualAmount >= effectiveProjection ? 'FAVORABLE' : 'BELOW_TARGET';
        }
      }
      rows.push({
        coa_code: coaCode,
        coa_name: overrideEntry.coa_name || coaCode,
        account_group: is_cost ? 'Beban Operasional' : 'Pendapatan',
        account_type,
        is_cost,
        owner_depts: normalizedDept ? [normalizedDept] : [],
        allocation_percent: 0,
        has_budget_allocation: false,
        base_projection: 0,
        topup_in: topupIn,
        transfer_in: transferIn,
        transfer_out: transferOut,
        net_adjustment: netAdjustment,
        effective_projection: effectiveProjection,
        actual_amount: actualAmount,
        variance_idr: varianceIdr,
        utilization_pct: utilizationPct,
        status,
        transaction_count: Number(overrideEntry.transaction_count || 0),
        transactions: Array.isArray(overrideEntry.lines) ? overrideEntry.lines : [],
      });
    }
  }

  rows.sort((a, b) => a.coa_code.localeCompare(b.coa_code));

  const totals = rows.reduce(
    (acc, r) => {
      if (r.is_cost) {
        acc.cost_base_projection = Math.round(acc.cost_base_projection + r.base_projection);
        acc.cost_net_adjustment = Math.round(acc.cost_net_adjustment + r.net_adjustment);
        acc.cost_effective_projection = Math.round(acc.cost_effective_projection + r.effective_projection);
        acc.cost_actual = Math.round(acc.cost_actual + r.actual_amount);
      } else {
        acc.revenue_projection = Math.round(acc.revenue_projection + r.effective_projection);
        acc.revenue_actual = Math.round(acc.revenue_actual + r.actual_amount);
      }
      acc.topup_total = Math.round(acc.topup_total + r.topup_in);
      acc.transfer_total = Math.round(acc.transfer_total + r.transfer_in);
      acc.transaction_count += Number(r.transaction_count || 0);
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
      transaction_count: 0,
      over_budget_count: 0,
      warning_count: 0,
    },
  );

  const costVarianceIdr = Math.round(totals.cost_effective_projection - totals.cost_actual);
  const costUtilizationPct =
    totals.cost_effective_projection > 0
      ? Number(((totals.cost_actual / totals.cost_effective_projection) * 100).toFixed(1))
      : totals.cost_actual > 0
        ? 100
        : 0;
  const netProfitProjection = Math.round(totals.revenue_projection - totals.cost_effective_projection);
  const netProfitActual = Math.round(totals.revenue_actual - totals.cost_actual);

  return {
    rows,
    summary: {
      ...totals,
      cost_variance_idr: costVarianceIdr,
      cost_utilization_pct: costUtilizationPct,
      net_profit_projection: netProfitProjection,
      net_profit_actual: netProfitActual,
      net_profit_variance: Math.round(netProfitActual - netProfitProjection),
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
