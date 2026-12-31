import pool from '../db/pool.js';
import {
  canManageFinanceData,
  normalizeDepartmentCodeAlias,
  recordAuditLog,
} from './accessScopeService.js';
import { loginHewMain } from './hewMainSyncService.js';
import {
  ALLOWED_ADJUSTMENT_TYPES,
  ALLOWED_REQUEST_CATEGORIES,
  ALLOWED_REQUEST_STATUSES,
  ALLOWED_REQUEST_URGENCIES,
  aggregateLedgerByDepartment,
  buildLkComparisonRows,
  computeApprovedAdjustmentImpact,
  currentPeriod,
  dateRangeForYearMonth,
  enrichTransactionsWithOdooLines,
  extractAccountMonthlyProjection,
  formatSqlDate,
  generateRequestNo,
  isValidPeriod,
  nextMonthPeriod,
  periodToYearMonth,
  resolveAccountAllocations,
  resolveBudgetPeriodStatus,
  validateSameDepartmentTransfer,
} from './reportingBudgetUtils.js';

const upstreamCache = new Map();
const ledgerSummaryCache = new Map();
const billAccountingDatesCache = new Map();
const deptOdooLinesCache = new Map();
const billDetailCache = new Map();
const UPSTREAM_TTL_MS = 60 * 1000;
const BILL_DETAIL_TTL_MS = 5 * 60 * 1000;
const SERVICE_TOKEN_TTL_MS = 15 * 60 * 1000;

let cachedServiceAuth = { token: '', username: '', expiresAt: 0 };
let pendingServiceLogin = null;

async function getHewServiceHeaders({ forceRefresh = false } = {}) {
  const baseUrl = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
  const username = String(process.env.HEW_API_USERNAME || '').trim();
  const password = String(process.env.HEW_API_PASSWORD || '').trim();
  if (!baseUrl || !username || !password) return null;

  const now = Date.now();
  if (!forceRefresh && cachedServiceAuth.token && cachedServiceAuth.expiresAt > now) {
    return {
      Accept: 'application/json',
      Authorization: `Bearer ${cachedServiceAuth.token}`,
      'x-username': cachedServiceAuth.username,
    };
  }

  if (forceRefresh) {
    cachedServiceAuth = { token: '', username: '', expiresAt: 0 };
  }

  if (!pendingServiceLogin) {
    const timeoutMs = Number(process.env.HEW_API_TIMEOUT_MS || 15000);
    pendingServiceLogin = loginHewMain({ baseUrl, username, password, timeoutMs })
      .then((token) => {
        if (token) {
          cachedServiceAuth = {
            token,
            username,
            expiresAt: Date.now() + SERVICE_TOKEN_TTL_MS,
          };
          return cachedServiceAuth;
        }
        return null;
      })
      .catch((err) => {
        console.warn('[reporting-budget] Service login HEW gagal:', err?.message || err);
        return null;
      })
      .finally(() => {
        pendingServiceLogin = null;
      });
  }

  const auth = await pendingServiceLogin;
  if (!auth?.token) return null;
  return {
    Accept: 'application/json',
    Authorization: `Bearer ${auth.token}`,
    'x-username': auth.username,
  };
}

/**
 * Fetch JSON dari API utama HEW dengan fallback kredensial service account.
 * Untuk endpoint /finance-budget/pnl/* (yang diproteksi menu Finance /accounting/pnl-budget),
 * gunakan preferServiceAuth=true agar user non-Finance (mis. Produksi) tetap mendapat data
 * budget departemennya sendiri (setelah difilter ketat per actorDept oleh reportingBudgetService).
 */
async function fetchHewWithAuthFallback(
  url,
  { userAuthHeader = '', preferServiceAuth = false, timeoutMs = 10000 } = {},
) {
  const userHeaders = userAuthHeader
    ? { Accept: 'application/json', Authorization: userAuthHeader }
    : null;

  const tryService = async () => {
    const svcHeaders = await getHewServiceHeaders();
    if (!svcHeaders) return null;
    let res = await fetchJsonSafe(url, svcHeaders, timeoutMs);
    if (res.status === 401) {
      const refreshed = await getHewServiceHeaders({ forceRefresh: true });
      if (refreshed) {
        res = await fetchJsonSafe(url, refreshed, timeoutMs);
      }
    }
    return res;
  };

  if (preferServiceAuth) {
    const svcRes = await tryService();
    if (svcRes && svcRes.ok) return svcRes;
    if (userHeaders) {
      const userRes = await fetchJsonSafe(url, userHeaders, timeoutMs);
      if (userRes.ok) return userRes;
      return svcRes || userRes;
    }
    return svcRes || fetchJsonSafe(url, { Accept: 'application/json' }, timeoutMs);
  }

  if (userHeaders) {
    const userRes = await fetchJsonSafe(url, userHeaders, timeoutMs);
    if (userRes.ok || (userRes.status !== 401 && userRes.status !== 403)) {
      return userRes;
    }
    const svcRes = await tryService();
    return svcRes?.ok ? svcRes : userRes;
  }

  const svcRes = await tryService();
  if (svcRes) return svcRes;
  return fetchJsonSafe(url, { Accept: 'application/json' }, timeoutMs);
}

function setBoundedCache(cacheMap, key, entry, maxEntries = 200) {
  const now = Date.now();
  for (const [k, v] of cacheMap.entries()) {
    if (!v || (v.expiresAt && v.expiresAt <= now)) {
      cacheMap.delete(k);
    }
  }
  while (cacheMap.size >= maxEntries) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey === undefined) break;
    cacheMap.delete(oldestKey);
  }
  cacheMap.set(key, entry);
}

function invalidateReportingCachesForYear(year) {
  const prefix = `${year}:`;
  for (const key of upstreamCache.keys()) {
    if (String(key).startsWith(prefix)) upstreamCache.delete(key);
  }
  ledgerSummaryCache.delete(`ledger:${year}`);
  billAccountingDatesCache.delete(`bill-meta:${year}`);
  for (const key of deptOdooLinesCache.keys()) {
    if (String(key).startsWith(prefix)) deptOdooLinesCache.delete(key);
  }
  billDetailCache.clear();
}

async function fetchJsonSafe(url, headers = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    const json = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, json };
  } catch (err) {
    return { ok: false, status: 0, json: null, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

const EXCLUDED_BUDGET_DEPT_CODES = new Set(['OPS']);

async function getDepartmentsMap() {
  const [rows] = await pool.query(
    'SELECT dept_code, name FROM departments WHERE is_active = 1 ORDER BY dept_code ASC',
  );
  const map = new Map();
  for (const r of rows) {
    const rawCode = String(r.dept_code || '').trim().toUpperCase();
    const code = normalizeDepartmentCodeAlias(rawCode) || rawCode;
    if (!code || EXCLUDED_BUDGET_DEPT_CODES.has(code)) continue;
    const isCanonicalRow = rawCode === code;
    if (!map.has(code) || isCanonicalRow) {
      map.set(code, { dept_code: code, name: r.name });
    }
  }
  if (!map.has('F&A')) {
    map.set('F&A', { dept_code: 'F&A', name: 'FINANCE, ACCOUNTING, & TAX' });
  }
  return map;
}

async function resolveEffectiveDept(req, requestedDeptCode = null, { allowOverrideForFinance = false } = {}) {
  const scope = req?.bscScope || { canAccessAll: false, deptCode: null };
  const isFinance = canManageFinanceData(scope);
  const deptMap = await getDepartmentsMap();

  let deptCode = scope.deptCode ? normalizeDepartmentCodeAlias(scope.deptCode) : null;
  if (allowOverrideForFinance && isFinance && requestedDeptCode && requestedDeptCode !== 'ALL') {
    deptCode = normalizeDepartmentCodeAlias(requestedDeptCode) || deptCode;
  }
  if (!deptCode && isFinance) {
    deptCode = 'F&A';
  }
  if (!deptCode || deptCode === '__UNASSIGNED__') {
    deptCode = '__UNASSIGNED__';
  }

  const deptName = deptMap.get(deptCode)?.name || (deptCode === '__UNASSIGNED__' ? 'Belum Terpetakan' : deptCode);
  return {
    dept_code: deptCode,
    dept_name: deptName,
    is_finance: isFinance,
    can_access_all: Boolean(scope.canAccessAll),
    departments: Array.from(deptMap.values()),
  };
}

/**
 * Menarik kombinasi data Proyeksi PnL (/finance-budget/pnl/*), Actual Odoo (/odoo/api/accounts/profit-loss),
 * dan fallback coa_master lokal. Di-cache 60 detik per tahun+bulan.
 */
async function loadUpstreamBudgetAndActual({ year, month = 0, authHeader = '', forceRefresh = false }) {
  const y = Number(year) || new Date().getFullYear();
  const m = Number(month) || 0;
  const cacheKey = `${y}:${m}`;

  if (forceRefresh) {
    invalidateReportingCachesForYear(y);
  } else {
    const cached = upstreamCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const baseRoot = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
  const odooBase = String(process.env.ODOO_API_URL || `${baseRoot}/odoo/api`).replace(/\/+$/, '');
  const timeoutMs = Math.min(12000, Number(process.env.ODOO_API_TIMEOUT_MS || 10000));

  const range = dateRangeForYearMonth(y, m);

  // Endpoint /finance-budget/pnl/* dibatasi menu Finance (/accounting/pnl-budget) di backend utama.
  // Gunakan service account (preferServiceAuth: true) agar user departemen non-Finance (mis. Produksi)
  // tidak terkena 403 saat membuka LK-Departemen; pembatasan akses per departemen tetap dijaga ketat di layer ini.
  const [coaMasterRowsRes, salesRes, costsRes, varianceRes, workflowRes, odooPnlRes] = await Promise.all([
    pool.query(`SELECT * FROM coa_master WHERE statement_type = 'PNL' AND is_active = 1 ORDER BY coa_code ASC`),
    fetchHewWithAuthFallback(`${baseRoot}/finance-budget/pnl/sales?year=${y}`, {
      userAuthHeader: authHeader,
      preferServiceAuth: true,
      timeoutMs,
    }),
    fetchHewWithAuthFallback(`${baseRoot}/finance-budget/pnl/costs?year=${y}`, {
      userAuthHeader: authHeader,
      preferServiceAuth: true,
      timeoutMs,
    }),
    fetchHewWithAuthFallback(`${baseRoot}/finance-budget/pnl/variance?year=${y}`, {
      userAuthHeader: authHeader,
      preferServiceAuth: true,
      timeoutMs,
    }),
    fetchHewWithAuthFallback(`${baseRoot}/finance-budget/pnl/workflow?year=${y}`, {
      userAuthHeader: authHeader,
      preferServiceAuth: true,
      timeoutMs,
    }),
    fetchHewWithAuthFallback(
      `${odooBase}/accounts/profit-loss?date_from=${range.dateFrom}&date_to=${range.dateTo}`,
      {
        userAuthHeader: authHeader,
        preferServiceAuth: false,
        timeoutMs,
      },
    ),
  ]);

  const coaMasterRows = coaMasterRowsRes[0] || [];
  const coaMasterMap = new Map(coaMasterRows.map((r) => [String(r.coa_code).trim(), r]));

  const mergedAccountsMap = new Map();

  // 1. Seed from upstream PnL Sales Budget
  const salesAccounts = Array.isArray(salesRes.json?.data?.accounts)
    ? salesRes.json.data.accounts
    : [];
  for (const acc of salesAccounts) {
    const code = String(acc.account_code || acc.coa_code || '').trim();
    if (!code) continue;
    const master = coaMasterMap.get(code) || null;
    mergedAccountsMap.set(code, {
      coa_code: code,
      coa_name: acc.account_name || acc.coa_name || master?.coa_name || code,
      account_group: acc.section || acc.category || master?.account_group || 'Pendapatan',
      monthly_projection: extractAccountMonthlyProjection(acc),
      allocations: resolveAccountAllocations(acc, master, { allowMasterFallback: true }),
      explicit_allocations: resolveAccountAllocations(acc, null, { allowMasterFallback: false }),
      source: 'PNL_SALES',
    });
  }

  // 2. Merge from upstream PnL Cost Budget (includes department_allocations!)
  const costAccounts = Array.isArray(costsRes.json?.data?.accounts)
    ? costsRes.json.data.accounts
    : [];
  for (const acc of costAccounts) {
    const code = String(acc.account_code || acc.coa_code || '').trim();
    if (!code) continue;
    const master = coaMasterMap.get(code) || null;
    mergedAccountsMap.set(code, {
      coa_code: code,
      coa_name: acc.account_name || acc.coa_name || master?.coa_name || code,
      account_group: acc.section || acc.category || master?.account_group || 'Beban Operasional',
      monthly_projection: extractAccountMonthlyProjection(acc),
      allocations: resolveAccountAllocations(acc, master, { allowMasterFallback: true }),
      explicit_allocations: resolveAccountAllocations(acc, null, { allowMasterFallback: false }),
      source: 'PNL_COSTS',
    });
  }

  // 3. Extract Odoo Actuals by CoA code
  const actualByCoa = new Map();
  const odooPayload = odooPnlRes.json?.data || odooPnlRes.json || {};
  const odooAccounts = Array.isArray(odooPayload?.accounts) ? odooPayload.accounts : [];
  for (const oa of odooAccounts) {
    const code = String(oa?.code || oa?.account_code || '').trim();
    if (!code) continue;
    const amount = Math.abs(Number(oa?.amount ?? oa?.balance ?? oa?.raw_balance ?? 0) || 0);
    actualByCoa.set(code, (actualByCoa.get(code) || 0) + amount);

    // Ensure actual accounts not in PnL budget still appear in LK Finance (and Dept if mapped in coa_master)
    if (!mergedAccountsMap.has(code)) {
      const master = coaMasterMap.get(code) || null;
      mergedAccountsMap.set(code, {
        coa_code: code,
        coa_name: oa?.name || master?.coa_name || code,
        account_group: master?.account_group || oa?.category || 'Operasional',
        monthly_projection: new Array(12).fill(0),
        allocations: resolveAccountAllocations(null, master, { allowMasterFallback: true }),
        explicit_allocations: [],
        source: 'ODOO_ONLY',
      });
    }
  }

  // 4. Ensure all active local coa_master PNL accounts exist for Finance Full LK
  for (const master of coaMasterRows) {
    const code = String(master.coa_code || '').trim();
    if (!code || mergedAccountsMap.has(code)) continue;
    mergedAccountsMap.set(code, {
      coa_code: code,
      coa_name: master.coa_name || code,
      account_group: master.account_group || 'Operasional',
      monthly_projection: new Array(12).fill(0),
      allocations: resolveAccountAllocations(null, master, { allowMasterFallback: true }),
      explicit_allocations: [],
      source: 'COA_MASTER',
    });
  }

  const budgetWorkflow =
    (workflowRes.ok && workflowRes.json?.data) ||
    costsRes.json?.data?.workflow ||
    salesRes.json?.data?.workflow ||
    null;
  const budgetStatus = resolveBudgetPeriodStatus(budgetWorkflow, m);

  const data = {
    year: y,
    month: m,
    range,
    accounts: Array.from(mergedAccountsMap.values()),
    actualByCoa,
    upstreamVariance: varianceRes.ok && varianceRes.json?.data ? varianceRes.json.data : null,
    odooSummary: odooPayload?.summary || null,
    budgetWorkflow,
    budgetStatus,
    sources: {
      pnl_sales_ok: Boolean(salesRes.ok && salesAccounts.length > 0),
      pnl_costs_ok: Boolean(costsRes.ok && costAccounts.length > 0),
      pnl_workflow_ok: Boolean(budgetWorkflow),
      odoo_actual_ok: Boolean(odooPnlRes.ok && odooAccounts.length > 0),
      coa_master_count: coaMasterRows.length,
    },
  };

  // Hanya cache hasil jika upstream berhasil merespons (hindari error caching 60 detik;
  // tetap cache tahun mendatang seperti 2027 saat budget PnL sudah ada meski actual Odoo masih kosong)
  if (data.sources.pnl_costs_ok || data.sources.pnl_sales_ok || data.sources.odoo_actual_ok) {
    setBoundedCache(upstreamCache, cacheKey, { data, expiresAt: Date.now() + UPSTREAM_TTL_MS }, 60);
  }
  return data;
}

/**
 * Mengambil peta metadata bill (Accounting Date = account.move.date, partner_name/Vendor, reference)
 * per bill_id & bill_number dari /accounting/ledger.
 */
async function loadBillAccountingDatesMap({ year, headers = {}, timeoutMs = 12000, forceRefresh = false }) {
  const y = Number(year) || new Date().getFullYear();
  const cacheKey = `bill-meta:${y}`;
  if (!forceRefresh) {
    const cached = billAccountingDatesCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const baseRoot = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
  const byId = new Map();
  const byNumber = new Map();
  const metaById = new Map();
  const metaByNumber = new Map();
  const hardMaxPages = 40; // hingga 8.000 bills/tahun
  let targetMaxPages = hardMaxPages;
  const pageSize = 200;
  let truncated = false;

  for (let page = 1; page <= targetMaxPages; page += 1) {
    const res = await fetchJsonSafe(
      `${baseRoot}/accounting/ledger?year=${y}&posted_only=false&page=${page}&page_size=${pageSize}`,
      headers,
      timeoutMs,
    );
    if (!res.ok || res.json?.success === false) break;
    const container = res.json?.data?.pagination ? res.json.data : res.json;
    const reportedTotalPages = Number(container?.pagination?.total_pages || 0);
    if (reportedTotalPages > 0) {
      targetMaxPages = Math.min(hardMaxPages, reportedTotalPages);
      if (reportedTotalPages > hardMaxPages) truncated = true;
    }
    const rows = Array.isArray(container?.data) ? container.data : [];
    for (const b of rows) {
      const accDate = String(b?.accounting_date || b?.date || '').trim();
      const cleanDate = /^\d{4}-\d{2}-\d{2}/.test(accDate) ? accDate.slice(0, 10) : '';
      const meta = {
        date: cleanDate,
        partner_name: String(b?.partner_name || '').trim(),
        reference: String(b?.reference || b?.po_reference_hint || '').trim(),
      };
      const id = Number(b?.id || b?.bill_id || 0);
      if (id > 0) {
        if (cleanDate) byId.set(id, cleanDate);
        metaById.set(id, meta);
      }
      const num = String(b?.bill_number || b?.name || '').trim();
      if (num) {
        if (cleanDate) byNumber.set(num, cleanDate);
        metaByNumber.set(num, meta);
      }
    }
    const hasNext = Boolean(container?.pagination?.has_next);
    if (!hasNext || rows.length === 0) break;
    if (page === targetMaxPages && hasNext) truncated = true;
  }

  const data = { byId, byNumber, metaById, metaByNumber, count: metaById.size, truncated };
  if (metaById.size > 0 || metaByNumber.size > 0) {
    setBoundedCache(
      billAccountingDatesCache,
      cacheKey,
      { data, expiresAt: Date.now() + UPSTREAM_TTL_MS },
      20,
    );
  }
  return data;
}

/**
 * Menarik realisasi per departemen (Analytic Distribution Odoo) dari /accounting/ledger-summary?year=YYYY.
 * Digunakan oleh LK-Departemen agar realisasi murni dari transaksi departemen (bukan bagi rata P&L global)
 * serta mendukung drill-down histori transaksi (BILL / Reference) dengan Accounting Date (account.move.date).
 */
async function loadLedgerSummaryForYear({ year, authHeader = '', forceRefresh = false }) {
  const y = Number(year) || new Date().getFullYear();
  const cacheKey = `ledger:${y}`;

  if (!forceRefresh) {
    const cached = ledgerSummaryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const baseRoot = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
  const timeoutMs = Math.min(15000, Number(process.env.ODOO_API_TIMEOUT_MS || 12000));

  let headers = authHeader
    ? { Accept: 'application/json', Authorization: authHeader }
    : (await getHewServiceHeaders()) || { Accept: 'application/json' };

  let res = await fetchJsonSafe(`${baseRoot}/accounting/ledger-summary?year=${y}`, headers, timeoutMs);
  if (!res.ok && (res.status === 401 || res.status === 403)) {
    const svcHeaders = await getHewServiceHeaders({ forceRefresh: res.status === 401 });
    if (svcHeaders) {
      headers = svcHeaders;
      res = await fetchJsonSafe(`${baseRoot}/accounting/ledger-summary?year=${y}`, headers, timeoutMs);
    }
  }
  const rawRows = Array.isArray(res.json?.data?.rows)
    ? res.json.data.rows
    : Array.isArray(res.json?.data)
      ? res.json.data
      : Array.isArray(res.json?.rows)
        ? res.json.rows
        : Array.isArray(res.json)
          ? res.json
          : [];

  let accountingDateByBillId = null;
  let accountingDateByBillNumber = null;
  let billMetaById = null;
  let billMetaByNumber = null;
  let accountingDateEnrichedCount = 0;
  if (res.ok && rawRows.length > 0) {
    const dateMap = await loadBillAccountingDatesMap({
      year: y,
      headers,
      timeoutMs,
      forceRefresh,
    });
    accountingDateByBillId = dateMap.byId;
    accountingDateByBillNumber = dateMap.byNumber;
    billMetaById = dateMap.metaById;
    billMetaByNumber = dateMap.metaByNumber;
    accountingDateEnrichedCount = dateMap.count;
  }

  const result = {
    ok: Boolean(res.ok && res.json?.success !== false),
    status: res.status,
    payload: res.json,
    rowCount: rawRows.length,
    accountingDateByBillId,
    accountingDateByBillNumber,
    billMetaById,
    billMetaByNumber,
    accountingDateEnrichedCount,
  };

  if (result.ok) {
    setBoundedCache(ledgerSummaryCache, cacheKey, { data: result, expiresAt: Date.now() + UPSTREAM_TTL_MS }, 20);
  }
  return result;
}

async function loadOdooDepartmentLines({ year, rawDeptNames = [], headers = {}, timeoutMs = 10000 }) {
  const y = Number(year) || new Date().getFullYear();
  const baseRoot = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
  const odooBase = String(process.env.ODOO_API_URL || `${baseRoot}/odoo/api`).replace(/\/+$/, '');
  const allLines = [];

  for (const rawName of rawDeptNames) {
    const deptName = String(rawName || '').trim();
    if (!deptName || deptName.toLowerCase() === 'tanpa departemen') continue;
    const cacheKey = `${y}:${deptName}`;
    const cached = deptOdooLinesCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      allLines.push(...cached.lines);
      continue;
    }

    const linesForDept = [];
    let offset = 0;
    const limit = 200;
    for (let page = 0; page < 25; page += 1) {
      const qs = new URLSearchParams({
        department: deptName,
        year: String(y),
        limit: String(limit),
        offset: String(offset),
      });
      const res = await fetchJsonSafe(
        `${odooBase}/accounts/budget-usage/department-lines?${qs.toString()}`,
        headers,
        timeoutMs,
      );
      if (!res.ok || res.json?.status === false) break;
      const batch = Array.isArray(res.json?.data?.lines) ? res.json.data.lines : [];
      linesForDept.push(...batch);
      const hasMore = Boolean(res.json?.data?.has_more);
      if (!hasMore || batch.length === 0) break;
      offset += batch.length;
    }

    if (linesForDept.length > 0) {
      setBoundedCache(
        deptOdooLinesCache,
        cacheKey,
        { lines: linesForDept, expiresAt: Date.now() + 2 * 60 * 1000 },
        80,
      );
      allLines.push(...linesForDept);
    }
  }

  return allLines;
}

async function loadBillDetailsBatch({ billIds = [], headers = {}, timeoutMs = 8000 }) {
  const baseRoot = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
  const uniqueIds = Array.from(
    new Set(billIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)),
  ).slice(0, 150);

  const map = new Map();
  const toFetch = [];

  for (const id of uniqueIds) {
    const cached = billDetailCache.get(id);
    if (cached && cached.expiresAt > Date.now()) {
      map.set(id, cached.detail);
    } else {
      toFetch.push(id);
    }
  }

  const batchSize = 10;
  for (let i = 0; i < toFetch.length; i += batchSize) {
    const slice = toFetch.slice(i, i + batchSize);
    const results = await Promise.all(
      slice.map(async (id) => {
        const res = await fetchJsonSafe(`${baseRoot}/accounting/ledger/${id}`, headers, timeoutMs);
        const detail = res.ok && res.json?.success !== false ? res.json?.data || res.json : null;
        return { id, detail };
      }),
    );
    for (const { id, detail } of results) {
      if (detail && typeof detail === 'object') {
        setBoundedCache(
          billDetailCache,
          id,
          { detail, expiresAt: Date.now() + BILL_DETAIL_TTL_MS },
          500,
        );
        map.set(id, detail);
      }
    }
  }

  return map;
}

/**
 * Lazy-load detail transaksi (Product / Label asli Odoo & Vendor) saat user membuka (expand) 1 CoA
 * pada halaman /reporting-budget/lk-departemen.
 */
export async function getCoaTransactionDetails(
  req,
  { year, month = 0, deptCode = '', coaCode = '' } = {},
) {
  const y = Number(year) || new Date().getFullYear();
  const m = Number(month) || 0;
  const targetCoa = String(coaCode || '').trim();
  if (!targetCoa) {
    const err = new Error('Kode CoA wajib diisi.');
    err.status = 400;
    throw err;
  }

  const requestedDept = String(deptCode || '').trim();
  const actorDept = await resolveEffectiveDept(req, requestedDept || null, {
    allowOverrideForFinance: true,
  });
  const effectiveDeptCode =
    actorDept.is_finance && requestedDept === '__UNMAPPED__'
      ? '__UNMAPPED__'
      : actorDept.dept_code;

  const authHeader = req?.headers?.authorization || '';
  const ledgerRes = await loadLedgerSummaryForYear({ year: y, authHeader });
  if (!ledgerRes.ok) {
    return { year: y, month: m, dept_code: effectiveDeptCode, coa_code: targetCoa, transactions: [] };
  }

  const ledgerByDept = aggregateLedgerByDepartment(ledgerRes.payload, {
    year: y,
    month: m,
    accountingDateByBillId: ledgerRes.accountingDateByBillId,
    accountingDateByBillNumber: ledgerRes.accountingDateByBillNumber,
    billMetaById: ledgerRes.billMetaById,
    billMetaByNumber: ledgerRes.billMetaByNumber,
  });

  const coaEntry = ledgerByDept.get(effectiveDeptCode)?.get(targetCoa);
  if (!coaEntry || !coaEntry.lines?.length) {
    return { year: y, month: m, dept_code: effectiveDeptCode, coa_code: targetCoa, transactions: [] };
  }

  const headers =
    (authHeader ? { Accept: 'application/json', Authorization: authHeader } : null) ||
    (await getHewServiceHeaders()) ||
    { Accept: 'application/json' };

  let enriched = coaEntry.lines;
  const needsProduct = enriched.some((tx) => !tx.product_name);

  if (needsProduct) {
    // 1. Ambil cepat dari /odoo/api/accounts/budget-usage/department-lines untuk 1 departemen ini
    const rawDeptNames = Array.isArray(coaEntry.raw_dept_names) ? coaEntry.raw_dept_names : [];
    const deptLines =
      rawDeptNames.length > 0
        ? await loadOdooDepartmentLines({ year: y, rawDeptNames, headers })
        : [];

    enriched = enrichTransactionsWithOdooLines(enriched, {
      deptLines,
      coaCode: targetCoa,
    });

    // 2. Untuk baris yang masih belum dapat product/label, tarik langsung detail bill /accounting/ledger/:bill_id
    const missingBillIds = enriched
      .filter((tx) => !tx.product_name && tx.bill_id)
      .map((tx) => tx.bill_id);

    if (missingBillIds.length > 0) {
      const billDetailsById = await loadBillDetailsBatch({ billIds: missingBillIds, headers });
      enriched = enrichTransactionsWithOdooLines(enriched, {
        billDetailsById,
        coaCode: targetCoa,
      });
    }
  }

  return {
    year: y,
    month: m,
    dept_code: effectiveDeptCode,
    coa_code: targetCoa,
    transactions: enriched,
  };
}

function resolveDeptCostStatus(effectiveProjection, actualAmount, utilizationPct) {
  if (effectiveProjection <= 0 && actualAmount <= 0) return 'NO_DATA';
  if (actualAmount > effectiveProjection) return 'OVER_BUDGET';
  if (utilizationPct >= 85) return 'WARNING';
  return 'FAVORABLE';
}

export async function getBudgetContext(req, { year, month = 0, deptCode = null } = {}) {
  const y = Number(year) || new Date().getFullYear();
  const m = Number(month) || 0;
  const actorDept = await resolveEffectiveDept(req, deptCode, { allowOverrideForFinance: true });
  const authHeader = req?.headers?.authorization || '';

  const [upstream, ledgerRes, [adjRows]] = await Promise.all([
    loadUpstreamBudgetAndActual({ year: y, month: m, authHeader }),
    loadLedgerSummaryForYear({ year: y, authHeader }),
    pool.query(`SELECT * FROM budget_adjustments WHERE fiscal_year = ? AND status = 'APPROVED'`, [y]),
  ]);

  const targetDeptCode = actorDept.dept_code !== '__UNASSIGNED__' ? actorDept.dept_code : null;
  const impact = computeApprovedAdjustmentImpact(adjRows, {
    deptCode: targetDeptCode,
    year: y,
    month: m,
  });

  const ledgerByDept = ledgerRes.ok
    ? aggregateLedgerByDepartment(ledgerRes.payload, {
        year: y,
        month: m,
        accountingDateByBillId: ledgerRes.accountingDateByBillId,
        accountingDateByBillNumber: ledgerRes.accountingDateByBillNumber,
        billMetaById: ledgerRes.billMetaById,
        billMetaByNumber: ledgerRes.billMetaByNumber,
      })
    : new Map();
  const deptActualOverride = targetDeptCode ? ledgerByDept.get(targetDeptCode) || new Map() : null;

  // Gunakan HANYA alokasi eksplisit dari /accounting/pnl-budget (tanpa fallback bagi rata coa_master)
  const explicitAccounts = upstream.accounts.map((a) => ({
    ...a,
    allocations: Array.isArray(a.explicit_allocations) ? a.explicit_allocations : [],
  }));

  const lkDept = buildLkComparisonRows({
    accounts: explicitAccounts,
    actualByCoaOverride: deptActualOverride,
    adjustmentImpact: impact,
    month: m,
    deptCode: targetDeptCode,
  });

  // Hanya tampilkan akun biaya yang memang dialokasikan ke departemen ini di /accounting/pnl-budget
  // (atau memiliki transaksi Analytic / adjustment departemen ini). Tidak fallback ke 120 COA korporat!
  const deptCostAccounts = lkDept.rows.filter((r) => r.is_cost);

  return {
    year: y,
    month: m,
    default_period: currentPeriod(),
    default_next_period: nextMonthPeriod(),
    user: {
      username: req?.user?.username || 'unknown',
      dept_code: actorDept.dept_code,
      dept_name: actorDept.dept_name,
      is_finance: actorDept.is_finance,
      can_access_all: actorDept.can_access_all,
    },
    departments: actorDept.departments,
    dept_accounts: deptCostAccounts,
    has_strict_dept_mapping: deptCostAccounts.length > 0,
    sources: {
      ...upstream.sources,
      ledger_analytic_ok: ledgerRes.ok,
      accounting_date_enriched_count: ledgerRes.accountingDateEnrichedCount || 0,
      realization_mode: 'ANALYTIC_LEDGER',
    },
  };
}

export async function getDepartmentLkComparison(
  req,
  { year, month = 0, deptCode = null, search = '', forceRefresh = false } = {},
) {
  const y = Number(year) || new Date().getFullYear();
  const m = Number(month) || 0;
  // Non-Finance users are STRICTLY locked to their own department!
  const actorDept = await resolveEffectiveDept(req, deptCode, { allowOverrideForFinance: true });
  const authHeader = req?.headers?.authorization || '';

  const requestedStr = String(deptCode || '').trim().toUpperCase();
  const isFinanceAllDepts = actorDept.is_finance && (!requestedStr || requestedStr === 'ALL');

  if (!isFinanceAllDepts && actorDept.dept_code === '__UNASSIGNED__') {
    return {
      scope_mode: 'DEPARTMENT',
      year: y,
      month: m,
      dept_code: '__UNASSIGNED__',
      dept_name: 'Departemen Belum Terpetakan',
      dept_filter: '__UNASSIGNED__',
      is_finance: actorDept.is_finance,
      departments: actorDept.departments,
      departments_data: [],
      rows: [],
      summary: {
        revenue_projection: 0,
        revenue_actual: 0,
        cost_base_projection: 0,
        cost_net_adjustment: 0,
        cost_effective_projection: 0,
        cost_actual: 0,
        cost_variance_idr: 0,
        cost_utilization_pct: 0,
        topup_total: 0,
        transfer_total: 0,
        transaction_count: 0,
        over_budget_count: 0,
        warning_count: 0,
        account_count: 0,
      },
      adjustments_applied: [],
      sources: { realization_mode: 'ANALYTIC_LEDGER' },
    };
  }

  const targetDepts = isFinanceAllDepts
    ? actorDept.departments
    : [{ dept_code: actorDept.dept_code, name: actorDept.dept_name }];

  const [upstream, ledgerRes, [adjRows]] = await Promise.all([
    loadUpstreamBudgetAndActual({ year: y, month: m, authHeader, forceRefresh }),
    loadLedgerSummaryForYear({ year: y, authHeader, forceRefresh }),
    isFinanceAllDepts
      ? pool.query(
          `SELECT * FROM budget_adjustments WHERE fiscal_year = ? AND status = 'APPROVED' ORDER BY reviewed_at DESC, id DESC`,
          [y],
        )
      : pool.query(
          `SELECT * FROM budget_adjustments WHERE fiscal_year = ? AND dept_code = ? AND status = 'APPROVED' ORDER BY reviewed_at DESC, id DESC`,
          [y, actorDept.dept_code],
        ),
  ]);

  const ledgerByDept = ledgerRes.ok
    ? aggregateLedgerByDepartment(ledgerRes.payload, {
        year: y,
        month: m,
        accountingDateByBillId: ledgerRes.accountingDateByBillId,
        accountingDateByBillNumber: ledgerRes.accountingDateByBillNumber,
        billMetaById: ledgerRes.billMetaById,
        billMetaByNumber: ledgerRes.billMetaByNumber,
      })
    : new Map();

  // LK-Departemen memakai HANYA alokasi eksplisit dari /accounting/pnl-budget (department_allocations),
  // TANPA fallback bagi rata coa_master (COA korporat / non-departemen tidak ikut dibagi ke departemen).
  const explicitDeptAccounts = upstream.accounts.map((a) => ({
    ...a,
    allocations: Array.isArray(a.explicit_allocations) ? a.explicit_allocations : [],
  }));

  const q = String(search || '').trim().toLowerCase();
  const departmentsData = [];

  for (const dept of targetDepts) {
    const deptImpact = computeApprovedAdjustmentImpact(adjRows, {
      deptCode: dept.dept_code,
      year: y,
      month: m,
    });
    // Selalu gunakan Map Analytic Distribution (tidak pernah bagi rata P&L global)
    const deptActualOverride = ledgerByDept.get(dept.dept_code) || new Map();

    const deptLk = buildLkComparisonRows({
      accounts: explicitDeptAccounts,
      actualByCoaOverride: deptActualOverride,
      adjustmentImpact: deptImpact,
      month: m,
      deptCode: dept.dept_code,
    });

    const deptMatchedQuery =
      !q || `${dept.dept_code} ${dept.name}`.toLowerCase().includes(q);
    const visibleRows = deptMatchedQuery
      ? deptLk.rows
      : deptLk.rows.filter((r) =>
          `${r.coa_code} ${r.coa_name} ${r.account_group}`.toLowerCase().includes(q),
        );

    if (q && !deptMatchedQuery && visibleRows.length === 0) continue;

    const transferOutTotal = Math.round(
      visibleRows.reduce((acc, r) => acc + Number(r.transfer_out || 0), 0),
    );
    const deptEffective = deptLk.summary.cost_effective_projection;
    const deptActual = deptLk.summary.cost_actual;
    const deptUtil = deptLk.summary.cost_utilization_pct;

    departmentsData.push({
      dept_code: dept.dept_code,
      dept_name: dept.name,
      mapped: true,
      account_count: visibleRows.length,
      transaction_count: Number(deptLk.summary.transaction_count || 0),
      base_projection: deptLk.summary.cost_base_projection,
      topup_in: deptLk.summary.topup_total,
      transfer_in: deptLk.summary.transfer_total,
      transfer_out: transferOutTotal,
      net_adjustment: deptLk.summary.cost_net_adjustment,
      effective_projection: deptEffective,
      actual_amount: deptActual,
      variance_idr: deptLk.summary.cost_variance_idr,
      utilization_pct: deptUtil,
      over_budget_count: deptLk.summary.over_budget_count,
      warning_count: deptLk.summary.warning_count,
      status: resolveDeptCostStatus(deptEffective, deptActual, deptUtil),
      rows: visibleRows.map((r) => ({
        ...r,
        dept_code: dept.dept_code,
        dept_name: dept.name,
      })),
    });
  }

  // Jika Finance melihat semua departemen dan ada transaksi Odoo tanpa Analytic Account departemen
  if (isFinanceAllDepts && ledgerByDept.has('__UNMAPPED__')) {
    const unmappedMap = ledgerByDept.get('__UNMAPPED__');
    if (unmappedMap && unmappedMap.size > 0) {
      const unmappedLk = buildLkComparisonRows({
        accounts: [],
        actualByCoaOverride: unmappedMap,
        adjustmentImpact: new Map(),
        month: m,
        deptCode: '__UNMAPPED__',
      });
      const deptMatchedQuery =
        !q || 'tanpa departemen belum mapped analytic'.includes(q);
      const visibleRows = deptMatchedQuery
        ? unmappedLk.rows
        : unmappedLk.rows.filter((r) =>
            `${r.coa_code} ${r.coa_name} ${r.account_group}`.toLowerCase().includes(q),
          );
      if (!q || deptMatchedQuery || visibleRows.length > 0) {
        departmentsData.push({
          dept_code: '__UNMAPPED__',
          dept_name: 'Tanpa Departemen (Belum Mapped Analytic)',
          mapped: false,
          account_count: visibleRows.length,
          transaction_count: Number(unmappedLk.summary.transaction_count || 0),
          base_projection: 0,
          topup_in: 0,
          transfer_in: 0,
          transfer_out: 0,
          net_adjustment: 0,
          effective_projection: 0,
          actual_amount: unmappedLk.summary.cost_actual,
          variance_idr: unmappedLk.summary.cost_variance_idr,
          utilization_pct: unmappedLk.summary.cost_utilization_pct,
          over_budget_count: unmappedLk.summary.over_budget_count,
          warning_count: unmappedLk.summary.warning_count,
          status: resolveDeptCostStatus(0, unmappedLk.summary.cost_actual, unmappedLk.summary.cost_utilization_pct),
          rows: visibleRows.map((r) => ({
            ...r,
            dept_code: '__UNMAPPED__',
            dept_name: 'Tanpa Departemen (Belum Mapped Analytic)',
          })),
        });
      }
    }
  }

  // Sort: departemen bermapping urut realisasi/budget terbesar dulu, unmapped paling bawah
  departmentsData.sort((a, b) => {
    if (a.mapped !== b.mapped) return a.mapped ? -1 : 1;
    return (
      b.actual_amount - a.actual_amount ||
      b.effective_projection - a.effective_projection ||
      a.dept_name.localeCompare(b.dept_name)
    );
  });

  const combinedRows = departmentsData.flatMap((d) => d.rows);
  const summaryTotals = departmentsData.reduce(
    (acc, d) => {
      acc.cost_base_projection += Number(d.base_projection || 0);
      acc.cost_net_adjustment += Number(d.net_adjustment || 0);
      acc.cost_effective_projection += Number(d.effective_projection || 0);
      acc.cost_actual += Number(d.actual_amount || 0);
      acc.topup_total += Number(d.topup_in || 0);
      acc.transfer_total += Number(d.transfer_in || 0);
      acc.transaction_count += Number(d.transaction_count || 0);
      acc.over_budget_count += Number(d.over_budget_count || 0);
      acc.warning_count += Number(d.warning_count || 0);
      acc.account_count += Number(d.account_count || 0);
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
      account_count: 0,
    },
  );
  const totalVariance = Math.round(
    summaryTotals.cost_effective_projection - summaryTotals.cost_actual,
  );
  const totalUtilization =
    summaryTotals.cost_effective_projection > 0
      ? Number(((summaryTotals.cost_actual / summaryTotals.cost_effective_projection) * 100).toFixed(1))
      : summaryTotals.cost_actual > 0
        ? 100
        : 0;

  return {
    scope_mode: 'DEPARTMENT',
    year: y,
    month: m,
    range: upstream.range,
    budget_status: upstream.budgetStatus,
    budget_workflow: upstream.budgetWorkflow,
    dept_code: isFinanceAllDepts ? 'ALL' : actorDept.dept_code,
    dept_name: isFinanceAllDepts ? 'Semua Departemen' : actorDept.dept_name,
    dept_filter: isFinanceAllDepts ? 'ALL' : actorDept.dept_code,
    is_finance: actorDept.is_finance,
    departments: actorDept.departments,
    departments_data: departmentsData,
    rows: combinedRows,
    summary: {
      ...summaryTotals,
      cost_variance_idr: totalVariance,
      cost_utilization_pct: totalUtilization,
      department_count: departmentsData.length,
    },
    adjustments_applied: adjRows.map((a) => ({
      id: Number(a.id),
      request_no: a.request_no,
      adjustment_type: a.adjustment_type,
      period: a.period,
      dept_code: a.dept_code,
      source_coa_code: a.source_coa_code,
      target_coa_code: a.target_coa_code,
      amount_idr: Math.round(Number(a.amount_idr)),
      reviewed_at: a.reviewed_at,
    })),
    sources: {
      ...upstream.sources,
      ledger_analytic_ok: ledgerRes.ok,
      ledger_row_count: ledgerRes.rowCount,
      accounting_date_enriched_count: ledgerRes.accountingDateEnrichedCount || 0,
      realization_mode: 'ANALYTIC_LEDGER',
    },
  };
}

export async function getFinanceFullLkComparison(
  req,
  { year, month = 0, deptFilter = 'ALL', search = '', forceRefresh = false } = {},
) {
  const y = Number(year) || new Date().getFullYear();
  const m = Number(month) || 0;
  const authHeader = req?.headers?.authorization || '';
  const deptMap = await getDepartmentsMap();

  const [upstream, ledgerRes, [adjRows]] = await Promise.all([
    loadUpstreamBudgetAndActual({ year: y, month: m, authHeader, forceRefresh }),
    loadLedgerSummaryForYear({ year: y, authHeader, forceRefresh }),
    pool.query(`SELECT * FROM budget_adjustments WHERE fiscal_year = ? AND status = 'APPROVED'`, [y]),
  ]);

  const filterDept =
    deptFilter && deptFilter !== 'ALL' ? normalizeDepartmentCodeAlias(deptFilter) : null;

  const ledgerByDept = ledgerRes.ok
    ? aggregateLedgerByDepartment(ledgerRes.payload, {
        year: y,
        month: m,
        accountingDateByBillId: ledgerRes.accountingDateByBillId,
        accountingDateByBillNumber: ledgerRes.accountingDateByBillNumber,
        billMetaById: ledgerRes.billMetaById,
        billMetaByNumber: ledgerRes.billMetaByNumber,
      })
    : new Map();

  // Alokasi eksplisit dari /accounting/pnl-budget untuk sinkronisasi 100% dengan /lk-departemen
  const explicitAccounts = upstream.accounts.map((a) => ({
    ...a,
    allocations: Array.isArray(a.explicit_allocations) ? a.explicit_allocations : [],
  }));

  const impact = computeApprovedAdjustmentImpact(adjRows, {
    deptCode: filterDept,
    year: y,
    month: m,
  });

  // Saat ALL: tampilkan konsolidasi P&L perusahaan lengkap (Pendapatan + HPP + Beban + Laba Bersih).
  // Saat difilter 1 departemen: pakai metode identik dengan /lk-departemen (alokasi eksplisit + Analytic Distribution).
  const comparison = filterDept
    ? buildLkComparisonRows({
        accounts: explicitAccounts,
        actualByCoaOverride: ledgerByDept.get(filterDept) || new Map(),
        adjustmentImpact: impact,
        month: m,
        deptCode: filterDept,
      })
    : buildLkComparisonRows({
        accounts: upstream.accounts,
        actualByCoa: upstream.actualByCoa,
        adjustmentImpact: impact,
        month: m,
        deptCode: null,
      });

  // Build Department Breakdown Summary selaras 100% dengan /reporting-budget/lk-departemen
  const departmentBreakdown = [];
  for (const dept of deptMap.values()) {
    const deptImpact = computeApprovedAdjustmentImpact(adjRows, {
      deptCode: dept.dept_code,
      year: y,
      month: m,
    });
    const deptLk = buildLkComparisonRows({
      accounts: explicitAccounts,
      actualByCoaOverride: ledgerByDept.get(dept.dept_code) || new Map(),
      adjustmentImpact: deptImpact,
      month: m,
      deptCode: dept.dept_code,
    });
    departmentBreakdown.push({
      dept_code: dept.dept_code,
      dept_name: dept.name,
      account_count: deptLk.summary.account_count,
      base_projection: deptLk.summary.cost_base_projection,
      net_adjustment: deptLk.summary.cost_net_adjustment,
      effective_projection: deptLk.summary.cost_effective_projection,
      actual_amount: deptLk.summary.cost_actual,
      variance_idr: deptLk.summary.cost_variance_idr,
      utilization_pct: deptLk.summary.cost_utilization_pct,
      over_budget_count: deptLk.summary.over_budget_count,
      status: resolveDeptCostStatus(
        deptLk.summary.cost_effective_projection,
        deptLk.summary.cost_actual,
        deptLk.summary.cost_utilization_pct,
      ),
    });
  }

  const q = String(search || '').trim().toLowerCase();
  const filteredRows = q
    ? comparison.rows.filter((r) =>
        `${r.coa_code} ${r.coa_name} ${r.account_group} ${(r.owner_depts || []).join(' ')}`
          .toLowerCase()
          .includes(q),
      )
    : comparison.rows;

  return {
    scope_mode: 'FINANCE',
    year: y,
    month: m,
    range: upstream.range,
    budget_status: upstream.budgetStatus,
    budget_workflow: upstream.budgetWorkflow,
    dept_filter: filterDept || 'ALL',
    departments: Array.from(deptMap.values()),
    rows: filteredRows,
    summary: comparison.summary,
    department_breakdown: departmentBreakdown,
    upstream_variance: upstream.upstreamVariance,
    odoo_summary: upstream.odooSummary,
    sources: {
      ...upstream.sources,
      ledger_analytic_ok: ledgerRes.ok,
      ledger_row_count: ledgerRes.rowCount,
    },
  };
}

export async function listAdjustments(
  req,
  { type = 'ALL', status = 'ALL', year = null, period = '', deptCode = 'ALL', scope = 'mine' } = {},
) {
  const actorDept = await resolveEffectiveDept(req, null, { allowOverrideForFinance: false });
  const isFinanceAllView = actorDept.is_finance && scope === 'all';

  const conditions = [];
  const params = [];

  if (!isFinanceAllView) {
    conditions.push('dept_code = ?');
    params.push(actorDept.dept_code);
  } else if (deptCode && deptCode !== 'ALL') {
    conditions.push('dept_code = ?');
    params.push(normalizeDepartmentCodeAlias(deptCode) || deptCode);
  }

  const normType = String(type || 'ALL').toUpperCase();
  if (ALLOWED_ADJUSTMENT_TYPES.has(normType)) {
    conditions.push('adjustment_type = ?');
    params.push(normType);
  }

  const normStatus = String(status || 'ALL').toUpperCase();
  if (normStatus !== 'ALL') {
    conditions.push('status = ?');
    params.push(normStatus);
  }

  if (year && Number.isInteger(Number(year))) {
    conditions.push('fiscal_year = ?');
    params.push(Number(year));
  }

  if (period && isValidPeriod(period)) {
    conditions.push('period = ?');
    params.push(period);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const [rows] = await pool.query(
    `SELECT * FROM budget_adjustments ${where} ORDER BY FIELD(status, 'PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'), id DESC LIMIT 200`,
    params,
  );

  // Summary counts
  const sumCond = !isFinanceAllView ? 'WHERE dept_code = ?' : '';
  const sumParams = !isFinanceAllView ? [actorDept.dept_code] : [];
  const [[stats]] = await pool.query(
    `SELECT
       SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending_count,
       SUM(CASE WHEN status = 'PENDING' AND adjustment_type = 'TOP_UP' THEN 1 ELSE 0 END) AS pending_topup,
       SUM(CASE WHEN status = 'PENDING' AND adjustment_type = 'TRANSFER' THEN 1 ELSE 0 END) AS pending_transfer,
       SUM(CASE WHEN status = 'PENDING' THEN amount_idr ELSE 0 END) AS pending_amount,
       SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_count,
       SUM(CASE WHEN status = 'APPROVED' AND adjustment_type = 'TOP_UP' THEN amount_idr ELSE 0 END) AS approved_topup_amount,
       SUM(CASE WHEN status = 'APPROVED' AND adjustment_type = 'TRANSFER' THEN amount_idr ELSE 0 END) AS approved_transfer_amount,
       SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_count
     FROM budget_adjustments ${sumCond}`,
    sumParams,
  );

  return {
    user_dept: {
      dept_code: actorDept.dept_code,
      dept_name: actorDept.dept_name,
      is_finance: actorDept.is_finance,
    },
    departments: actorDept.departments,
    stats: {
      pending_count: Number(stats?.pending_count || 0),
      pending_topup: Number(stats?.pending_topup || 0),
      pending_transfer: Number(stats?.pending_transfer || 0),
      pending_amount: Number(stats?.pending_amount || 0),
      approved_count: Number(stats?.approved_count || 0),
      approved_topup_amount: Number(stats?.approved_topup_amount || 0),
      approved_transfer_amount: Number(stats?.approved_transfer_amount || 0),
      rejected_count: Number(stats?.rejected_count || 0),
    },
    items: rows.map((r) => ({
      ...r,
      id: Number(r.id),
      fiscal_year: Number(r.fiscal_year),
      amount_idr: Number(r.amount_idr),
    })),
  };
}

async function nextSequenceForTable(tableName, prefix, period) {
  const likePattern = `${prefix}-${String(period).replace('-', '')}-%`;
  const [[row]] = await pool.query(
    `SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(request_no, '-', -1) AS UNSIGNED)), 0) AS max_seq
     FROM \`${tableName}\`
     WHERE request_no LIKE ?`,
    [likePattern],
  );
  return Number(row?.max_seq || 0) + 1;
}

export async function createAdjustment(payload = {}, req = null) {
  const adjustmentType = String(payload.adjustment_type || '').trim().toUpperCase();
  if (!ALLOWED_ADJUSTMENT_TYPES.has(adjustmentType)) {
    const err = new Error('Jenis pengajuan tidak valid (gunakan TOP_UP atau TRANSFER).');
    err.status = 400;
    throw err;
  }

  const period = isValidPeriod(payload.period) ? String(payload.period).trim() : currentPeriod();
  const ym = periodToYearMonth(period);
  const actor = String(req?.user?.username || 'user');
  const actorDept = await resolveEffectiveDept(req, payload.dept_code || null, {
    allowOverrideForFinance: true,
  });

  if (actorDept.dept_code === '__UNASSIGNED__') {
    const err = new Error('Departemen akun Anda belum terpetakan. Hubungi administrator.');
    err.status = 400;
    throw err;
  }

  const amount = Math.round(Number(payload.amount_idr));
  if (!Number.isFinite(amount) || amount <= 0) {
    const err = new Error('Nominal pengajuan harus lebih besar dari 0.');
    err.status = 400;
    throw err;
  }

  const reason = String(payload.reason || '').trim();
  if (reason.length < 5) {
    const err = new Error('Alasan / justifikasi pengajuan wajib diisi (minimal 5 karakter).');
    err.status = 400;
    throw err;
  }

  const targetCoaCode = String(payload.target_coa_code || '').trim().slice(0, 40);
  let targetCoaName = String(payload.target_coa_name || targetCoaCode).trim().slice(0, 255);
  if (!targetCoaCode) {
    const err = new Error('Akun CoA tujuan wajib dipilih.');
    err.status = 400;
    throw err;
  }

  // Ambil konteks alokasi anggaran departemen untuk memvalidasi kepemilikan CoA & kecukupan saldo
  const ctx = await getBudgetContext(req, {
    year: ym.year,
    month: 0,
    deptCode: actorDept.dept_code,
  });
  const deptAccountMap = new Map(
    (ctx.dept_accounts || []).map((a) => [String(a.coa_code || '').trim(), a]),
  );

  let sourceCoaCode = null;
  let sourceCoaName = null;

  if (adjustmentType === 'TOP_UP') {
    if (ctx.has_strict_dept_mapping && !deptAccountMap.has(targetCoaCode)) {
      const err = new Error(
        `Akun CoA ${targetCoaCode} bukan merupakan akun anggaran milik departemen ${actorDept.dept_code}.`,
      );
      err.status = 400;
      throw err;
    }
    const matchedTarget = deptAccountMap.get(targetCoaCode);
    if (matchedTarget?.coa_name) {
      targetCoaName = String(matchedTarget.coa_name).trim().slice(0, 255);
    }
  }

  if (adjustmentType === 'TRANSFER') {
    // Strictly validate same-department transfer!
    const allowedSet = new Set(deptAccountMap.keys());
    const check = validateSameDepartmentTransfer({
      requesterDeptCode: actorDept.dept_code,
      requestedDeptCode: payload.target_dept_code || payload.source_dept_code || null,
      sourceCoaCode: payload.source_coa_code,
      targetCoaCode,
      amountIdr: amount,
      allowedDeptCoaCodes: allowedSet,
    });

    if (!check.ok) {
      const err = new Error(check.message);
      err.status = 400;
      throw err;
    }

    sourceCoaCode = check.source_coa_code.slice(0, 40);
    const matchedSource = deptAccountMap.get(sourceCoaCode);
    const matchedTarget = deptAccountMap.get(targetCoaCode);

    // Pastikan CoA sumber memiliki sisa pagu efektif yang cukup (memperhitungkan pending transfer keluar)
    const [[pendingOutRow]] = await pool.query(
      `SELECT COALESCE(SUM(amount_idr), 0) AS pending_out
       FROM budget_adjustments
       WHERE adjustment_type = 'TRANSFER'
         AND status = 'PENDING'
         AND dept_code = ?
         AND fiscal_year = ?
         AND source_coa_code = ?`,
      [actorDept.dept_code, ym.year, sourceCoaCode],
    );
    const pendingOut = Math.round(Number(pendingOutRow?.pending_out || 0));
    const sourceEffective = Math.round(Number(matchedSource?.effective_projection || 0));
    const availableToTransfer = Math.max(0, sourceEffective - pendingOut);
    if (sourceEffective <= 0 || amount > availableToTransfer) {
      const err = new Error(
        `Nominal alih budget (Rp ${amount.toLocaleString('id-ID')}) melebihi sisa pagu tersedia pada CoA sumber ${sourceCoaCode} (tersedia Rp ${availableToTransfer.toLocaleString('id-ID')}).`,
      );
      err.status = 400;
      throw err;
    }

    sourceCoaName = String(matchedSource?.coa_name || payload.source_coa_name || sourceCoaCode)
      .trim()
      .slice(0, 255);
    if (matchedTarget?.coa_name) {
      targetCoaName = String(matchedTarget.coa_name).trim().slice(0, 255);
    }
  }

  const prefix = adjustmentType === 'TOP_UP' ? 'TU' : 'AB';
  const referenceNote = payload.reference_note ? String(payload.reference_note).trim().slice(0, 255) : null;

  let insertedId = null;
  let requestNo = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const seq = (await nextSequenceForTable('budget_adjustments', prefix, period)) + attempt;
    requestNo = generateRequestNo(prefix, period, seq);
    try {
      const [res] = await pool.query(
        `INSERT INTO budget_adjustments
           (request_no, adjustment_type, dept_code, dept_name, fiscal_year, period,
            source_coa_code, source_coa_name, target_coa_code, target_coa_name,
            amount_idr, reason, reference_note, status, requested_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
        [
          requestNo,
          adjustmentType,
          actorDept.dept_code,
          actorDept.dept_name,
          ym.year,
          period,
          sourceCoaCode,
          sourceCoaName,
          targetCoaCode,
          targetCoaName,
          amount,
          reason,
          referenceNote,
          actor,
        ],
      );
      insertedId = res.insertId;
      break;
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY' || attempt === 4) throw err;
    }
  }

  const [[created]] = await pool.query('SELECT * FROM budget_adjustments WHERE id = ?', [insertedId]);

  await recordAuditLog({
    req,
    action: adjustmentType === 'TOP_UP' ? 'CREATE_TOP_UP' : 'CREATE_TRANSFER',
    entityType: 'REPORTING_BUDGET',
    entityId: created.request_no,
    period,
    summary:
      adjustmentType === 'TOP_UP'
        ? `Pengajuan Top Up ${created.request_no} (${actorDept.dept_code}) CoA ${targetCoaCode} sebesar Rp ${amount.toLocaleString('id-ID')}`
        : `Pengajuan Alih Budget ${created.request_no} (${actorDept.dept_code}) ${sourceCoaCode} -> ${targetCoaCode} sebesar Rp ${amount.toLocaleString('id-ID')}`,
    after: { ...created, amount_idr: Number(created.amount_idr) },
  });

  return { ...created, id: Number(created.id), amount_idr: Number(created.amount_idr) };
}

export async function cancelAdjustment(id, req = null) {
  const numId = Number(id);
  const [[existing]] = await pool.query('SELECT * FROM budget_adjustments WHERE id = ?', [numId]);
  if (!existing) {
    const err = new Error('Pengajuan tidak ditemukan.');
    err.status = 404;
    throw err;
  }

  const actorDept = await resolveEffectiveDept(req);
  if (!actorDept.is_finance && existing.dept_code !== actorDept.dept_code) {
    const err = new Error('Anda hanya dapat membatalkan pengajuan milik departemen sendiri.');
    err.status = 403;
    throw err;
  }

  if (existing.status !== 'PENDING') {
    const err = new Error('Hanya pengajuan berstatus PENDING yang dapat dibatalkan.');
    err.status = 400;
    throw err;
  }

  const [updRes] = await pool.query(
    `UPDATE budget_adjustments SET status = 'CANCELLED' WHERE id = ? AND status = 'PENDING'`,
    [numId],
  );
  if (Number(updRes.affectedRows) !== 1) {
    const err = new Error('Pengajuan sudah diproses atau dibatalkan oleh aksi lain. Muat ulang data.');
    err.status = 409;
    throw err;
  }
  const [[updated]] = await pool.query('SELECT * FROM budget_adjustments WHERE id = ?', [numId]);

  await recordAuditLog({
    req,
    action: 'CANCEL_ADJUSTMENT',
    entityType: 'REPORTING_BUDGET',
    entityId: existing.request_no,
    period: existing.period,
    summary: `Pembatalan pengajuan ${existing.request_no}`,
    before: { status: existing.status },
    after: { status: 'CANCELLED' },
  });

  return { ...updated, id: Number(updated.id), amount_idr: Number(updated.amount_idr) };
}

export async function reviewAdjustment(id, { decision, review_notes = '' } = {}, req = null) {
  const numId = Number(id);
  const normDecision = String(decision || '').trim().toUpperCase();
  if (normDecision !== 'APPROVED' && normDecision !== 'REJECTED') {
    const err = new Error('Keputusan review harus APPROVED atau REJECTED.');
    err.status = 400;
    throw err;
  }

  const notes = String(review_notes || '').trim().slice(0, 500);
  if (normDecision === 'REJECTED' && !notes) {
    const err = new Error('Alasan penolakan wajib diisi.');
    err.status = 400;
    throw err;
  }

  const [[existing]] = await pool.query('SELECT * FROM budget_adjustments WHERE id = ?', [numId]);
  if (!existing) {
    const err = new Error('Pengajuan tidak ditemukan.');
    err.status = 404;
    throw err;
  }
  if (existing.status !== 'PENDING') {
    const err = new Error(`Pengajuan ini sudah diproses dengan status ${existing.status}.`);
    err.status = 400;
    throw err;
  }

  const reviewer = String(req?.user?.username || 'finance');
  const [updRes] = await pool.query(
    `UPDATE budget_adjustments
     SET status = ?, reviewed_by = ?, reviewed_at = NOW(), review_notes = ?
     WHERE id = ? AND status = 'PENDING'`,
    [normDecision, reviewer, notes || null, numId],
  );
  if (Number(updRes.affectedRows) !== 1) {
    const err = new Error('Pengajuan ini sudah diproses atau dibatalkan oleh aksi lain. Muat ulang data.');
    err.status = 409;
    throw err;
  }

  const [[updated]] = await pool.query('SELECT * FROM budget_adjustments WHERE id = ?', [numId]);

  await recordAuditLog({
    req,
    action: normDecision === 'APPROVED' ? 'APPROVE_ADJUSTMENT' : 'REJECT_ADJUSTMENT',
    entityType: 'REPORTING_BUDGET',
    entityId: existing.request_no,
    period: existing.period,
    summary: `${normDecision === 'APPROVED' ? 'Menyetujui' : 'Menolak'} ${existing.adjustment_type} ${existing.request_no} (${existing.dept_code})${notes ? `: ${notes}` : ''}`,
    before: { status: 'PENDING' },
    after: { status: normDecision, reviewed_by: reviewer, review_notes: notes || null },
  });

  return { ...updated, id: Number(updated.id), amount_idr: Number(updated.amount_idr) };
}

export async function listNonRegularRequests(
  req,
  { targetPeriod = '', status = 'ALL', urgency = 'ALL', deptCode = 'ALL', search = '' } = {},
) {
  const actorDept = await resolveEffectiveDept(req, null, { allowOverrideForFinance: false });
  const isFinance = actorDept.is_finance;

  const conditions = [];
  const params = [];

  if (!isFinance) {
    conditions.push('dept_code = ?');
    params.push(actorDept.dept_code);
  } else if (deptCode && deptCode !== 'ALL') {
    conditions.push('dept_code = ?');
    params.push(normalizeDepartmentCodeAlias(deptCode) || deptCode);
  }

  if (targetPeriod && targetPeriod !== 'ALL' && isValidPeriod(targetPeriod)) {
    conditions.push('target_period = ?');
    params.push(targetPeriod);
  }

  const normStatus = String(status || 'ALL').toUpperCase();
  if (ALLOWED_REQUEST_STATUSES.has(normStatus)) {
    conditions.push('status = ?');
    params.push(normStatus);
  }

  const normUrgency = String(urgency || 'ALL').toUpperCase();
  if (ALLOWED_REQUEST_URGENCIES.has(normUrgency)) {
    conditions.push('urgency = ?');
    params.push(normUrgency);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const [rows] = await pool.query(
    `SELECT * FROM budget_non_regular_requests ${where}
     ORDER BY target_period DESC, FIELD(urgency, 'CRITICAL', 'HIGH', 'MEDIUM', 'LOW'), id DESC
     LIMIT 300`,
    params,
  );

  const q = String(search || '').trim().toLowerCase();
  const formatted = rows
    .map((r) => ({
      ...r,
      id: Number(r.id),
      estimated_amount_idr: Number(r.estimated_amount_idr),
      expected_date: formatSqlDate(r.expected_date, null),
    }))
    .filter((r) => {
      if (!q) return true;
      return `${r.request_no} ${r.dept_code} ${r.dept_name} ${r.title} ${r.category} ${r.coa_code || ''} ${r.description}`
        .toLowerCase()
        .includes(q);
    });

  // Aggregated cashflow summary (especially helpful for Finance planning next month's budget!)
  const byDeptMap = new Map();
  let totalEstimated = 0;
  let plannedEstimated = 0;
  let submittedCount = 0;
  let criticalHighCount = 0;

  for (const item of formatted) {
    if (item.status !== 'REJECTED') {
      totalEstimated += item.estimated_amount_idr;
    }
    if (item.status === 'PLANNED') {
      plannedEstimated += item.estimated_amount_idr;
    }
    if (item.status === 'SUBMITTED') submittedCount += 1;
    if (item.urgency === 'CRITICAL' || item.urgency === 'HIGH') criticalHighCount += 1;

    if (!byDeptMap.has(item.dept_code)) {
      byDeptMap.set(item.dept_code, {
        dept_code: item.dept_code,
        dept_name: item.dept_name || item.dept_code,
        request_count: 0,
        total_amount_idr: 0,
        planned_amount_idr: 0,
      });
    }
    const bucket = byDeptMap.get(item.dept_code);
    bucket.request_count += 1;
    if (item.status !== 'REJECTED') bucket.total_amount_idr += item.estimated_amount_idr;
    if (item.status === 'PLANNED') bucket.planned_amount_idr += item.estimated_amount_idr;
  }

  return {
    default_target_period: nextMonthPeriod(),
    user_dept: {
      dept_code: actorDept.dept_code,
      dept_name: actorDept.dept_name,
      is_finance: isFinance,
    },
    departments: actorDept.departments,
    summary: {
      total_requests: formatted.length,
      submitted_count: submittedCount,
      critical_high_count: criticalHighCount,
      total_estimated_idr: Math.round(totalEstimated),
      planned_estimated_idr: Math.round(plannedEstimated),
    },
    department_summary: Array.from(byDeptMap.values()).sort(
      (a, b) => b.total_amount_idr - a.total_amount_idr,
    ),
    items: formatted,
  };
}

export async function createNonRegularRequest(payload = {}, req = null) {
  const actor = String(req?.user?.username || 'user');
  const actorDept = await resolveEffectiveDept(req, payload.dept_code || null, {
    allowOverrideForFinance: true,
  });

  if (actorDept.dept_code === '__UNASSIGNED__') {
    const err = new Error('Departemen akun Anda belum terpetakan. Hubungi administrator.');
    err.status = 400;
    throw err;
  }

  const targetPeriod = isValidPeriod(payload.target_period)
    ? String(payload.target_period).trim()
    : nextMonthPeriod();
  const title = String(payload.title || '').trim().slice(0, 200);
  if (title.length < 3) {
    const err = new Error('Judul kebutuhan pengeluaran non-reguler wajib diisi (minimal 3 karakter).');
    err.status = 400;
    throw err;
  }

  const amount = Math.round(Number(payload.estimated_amount_idr));
  if (!Number.isFinite(amount) || amount <= 0) {
    const err = new Error('Estimasi nominal pengeluaran harus lebih besar dari 0.');
    err.status = 400;
    throw err;
  }

  const description = String(payload.description || '').trim();
  if (description.length < 5) {
    const err = new Error('Penjelasan / alasan pengeluaran non-reguler wajib diisi.');
    err.status = 400;
    throw err;
  }

  const rawCat = String(payload.category || 'OPERASIONAL').trim().toUpperCase();
  const category = ALLOWED_REQUEST_CATEGORIES.has(rawCat) ? rawCat : 'LAINNYA';
  const rawUrg = String(payload.urgency || 'MEDIUM').trim().toUpperCase();
  const urgency = ALLOWED_REQUEST_URGENCIES.has(rawUrg) ? rawUrg : 'MEDIUM';
  const coaCode = payload.coa_code ? String(payload.coa_code).trim().slice(0, 40) : null;
  const coaName = payload.coa_name ? String(payload.coa_name).trim().slice(0, 255) : coaCode;
  const expectedDate = formatSqlDate(payload.expected_date, null);

  let insertedId = null;
  let requestNo = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const seq = (await nextSequenceForTable('budget_non_regular_requests', 'NR', targetPeriod)) + attempt;
    requestNo = generateRequestNo('NR', targetPeriod, seq);
    try {
      const [res] = await pool.query(
        `INSERT INTO budget_non_regular_requests
           (request_no, dept_code, dept_name, target_period, title, category,
            coa_code, coa_name, estimated_amount_idr, urgency, expected_date, description,
            status, requested_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?)`,
        [
          requestNo,
          actorDept.dept_code,
          actorDept.dept_name,
          targetPeriod,
          title,
          category,
          coaCode,
          coaName,
          amount,
          urgency,
          expectedDate,
          description,
          actor,
        ],
      );
      insertedId = res.insertId;
      break;
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY' || attempt === 4) throw err;
    }
  }

  const [[created]] = await pool.query('SELECT * FROM budget_non_regular_requests WHERE id = ?', [
    insertedId,
  ]);

  await recordAuditLog({
    req,
    action: 'CREATE_NON_REGULAR_REQUEST',
    entityType: 'REPORTING_BUDGET',
    entityId: created.request_no,
    period: targetPeriod,
    summary: `Request pengeluaran non-reguler ${created.request_no} (${actorDept.dept_code}) untuk ${targetPeriod}: ${title}`,
    after: { ...created, estimated_amount_idr: Number(created.estimated_amount_idr) },
  });

  return {
    ...created,
    id: Number(created.id),
    estimated_amount_idr: Number(created.estimated_amount_idr),
    expected_date: formatSqlDate(created.expected_date, null),
  };
}

export async function updateNonRegularRequest(id, payload = {}, req = null) {
  const numId = Number(id);
  const [[existing]] = await pool.query('SELECT * FROM budget_non_regular_requests WHERE id = ?', [
    numId,
  ]);
  if (!existing) {
    const err = new Error('Data request pengeluaran tidak ditemukan.');
    err.status = 404;
    throw err;
  }

  const actorDept = await resolveEffectiveDept(req);
  if (!actorDept.is_finance && existing.dept_code !== actorDept.dept_code) {
    const err = new Error('Anda hanya dapat mengubah request milik departemen sendiri.');
    err.status = 403;
    throw err;
  }
  if (!actorDept.is_finance && existing.status !== 'SUBMITTED') {
    const err = new Error('Request yang sudah ditinjau Finance tidak dapat diubah lagi.');
    err.status = 400;
    throw err;
  }

  const title = payload.title !== undefined ? String(payload.title).trim().slice(0, 200) : existing.title;
  if (title.length < 3) {
    const err = new Error('Judul kebutuhan pengeluaran non-reguler wajib diisi (minimal 3 karakter).');
    err.status = 400;
    throw err;
  }
  const targetPeriod =
    payload.target_period && isValidPeriod(payload.target_period)
      ? String(payload.target_period).trim()
      : existing.target_period;
  const amount =
    payload.estimated_amount_idr !== undefined
      ? Math.round(Number(payload.estimated_amount_idr))
      : Math.round(Number(existing.estimated_amount_idr));
  if (!Number.isFinite(amount) || amount <= 0) {
    const err = new Error('Estimasi nominal harus lebih besar dari 0.');
    err.status = 400;
    throw err;
  }

  const rawCat = String(payload.category || existing.category).trim().toUpperCase();
  const category = ALLOWED_REQUEST_CATEGORIES.has(rawCat) ? rawCat : existing.category;
  const rawUrg = String(payload.urgency || existing.urgency).trim().toUpperCase();
  const urgency = ALLOWED_REQUEST_URGENCIES.has(rawUrg) ? rawUrg : existing.urgency;
  const coaCode =
    payload.coa_code !== undefined
      ? String(payload.coa_code || '').trim().slice(0, 40) || null
      : existing.coa_code;
  const coaName =
    payload.coa_name !== undefined
      ? String(payload.coa_name || '').trim().slice(0, 255) || coaCode
      : existing.coa_name;
  const expectedDate =
    payload.expected_date !== undefined
      ? formatSqlDate(payload.expected_date, null)
      : formatSqlDate(existing.expected_date, null);
  const description =
    payload.description !== undefined ? String(payload.description).trim() : existing.description;
  if (description.length < 5) {
    const err = new Error('Penjelasan / alasan pengeluaran non-reguler wajib diisi (minimal 5 karakter).');
    err.status = 400;
    throw err;
  }

  await pool.query(
    `UPDATE budget_non_regular_requests
     SET target_period = ?, title = ?, category = ?, coa_code = ?, coa_name = ?,
         estimated_amount_idr = ?, urgency = ?, expected_date = ?, description = ?
     WHERE id = ?`,
    [targetPeriod, title, category, coaCode, coaName, amount, urgency, expectedDate, description, numId],
  );

  const [[updated]] = await pool.query('SELECT * FROM budget_non_regular_requests WHERE id = ?', [
    numId,
  ]);

  await recordAuditLog({
    req,
    action: 'UPDATE_NON_REGULAR_REQUEST',
    entityType: 'REPORTING_BUDGET',
    entityId: updated.request_no,
    period: targetPeriod,
    summary: `Perbarui request non-reguler ${updated.request_no} (${updated.dept_code}): ${title}`,
    before: {
      target_period: existing.target_period,
      title: existing.title,
      coa_code: existing.coa_code,
      estimated_amount_idr: Number(existing.estimated_amount_idr),
      urgency: existing.urgency,
    },
    after: {
      target_period: updated.target_period,
      title: updated.title,
      coa_code: updated.coa_code,
      estimated_amount_idr: Number(updated.estimated_amount_idr),
      urgency: updated.urgency,
    },
  });

  return {
    ...updated,
    id: Number(updated.id),
    estimated_amount_idr: Number(updated.estimated_amount_idr),
    expected_date: formatSqlDate(updated.expected_date, null),
  };
}

export async function reviewNonRegularRequest(id, { status, finance_notes = '' } = {}, req = null) {
  const numId = Number(id);
  const normStatus = String(status || '').trim().toUpperCase();
  if (!ALLOWED_REQUEST_STATUSES.has(normStatus) || normStatus === 'SUBMITTED') {
    const err = new Error('Status tindak lanjut Finance harus REVIEWED, PLANNED, DEFERRED, atau REJECTED.');
    err.status = 400;
    throw err;
  }

  const [[existing]] = await pool.query('SELECT * FROM budget_non_regular_requests WHERE id = ?', [
    numId,
  ]);
  if (!existing) {
    const err = new Error('Data request pengeluaran tidak ditemukan.');
    err.status = 404;
    throw err;
  }

  const notes = String(finance_notes || '').trim().slice(0, 500);
  if ((normStatus === 'REJECTED' || normStatus === 'DEFERRED') && !notes) {
    const err = new Error('Catatan Finance wajib diisi untuk status Ditunda atau Ditolak.');
    err.status = 400;
    throw err;
  }

  const reviewer = String(req?.user?.username || 'finance');
  await pool.query(
    `UPDATE budget_non_regular_requests
     SET status = ?, finance_notes = ?, finance_reviewed_by = ?, finance_reviewed_at = NOW()
     WHERE id = ?`,
    [normStatus, notes || null, reviewer, numId],
  );

  const [[updated]] = await pool.query('SELECT * FROM budget_non_regular_requests WHERE id = ?', [
    numId,
  ]);

  await recordAuditLog({
    req,
    action: 'REVIEW_NON_REGULAR_REQUEST',
    entityType: 'REPORTING_BUDGET',
    entityId: existing.request_no,
    period: existing.target_period,
    summary: `Finance menandai request ${existing.request_no} (${existing.dept_code}) sebagai ${normStatus}${notes ? `: ${notes}` : ''}`,
    before: { status: existing.status },
    after: { status: normStatus, finance_notes: notes || null, finance_reviewed_by: reviewer },
  });

  return {
    ...updated,
    id: Number(updated.id),
    estimated_amount_idr: Number(updated.estimated_amount_idr),
    expected_date: formatSqlDate(updated.expected_date, null),
  };
}
