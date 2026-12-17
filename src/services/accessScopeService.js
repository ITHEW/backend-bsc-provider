import pool from '../db/pool.js';

export const FULL_ACCESS_GROUPS = new Set([1, 12, 19, 31]);

const ADMIN_ROLE_ALLOWLIST = new Set([
  'Admin HRIS',
  'Admin MR',
  'Admin FAT',
  'BOD',
  'MR',
  'Super Admin',
]);

const DEPT_ALIAS_MAP = {
  FAT: 'F&A',
  FA: 'F&A',
  'FINANCE ACCOUNTING': 'F&A',
  'FINANCE AND ACCOUNTING': 'F&A',
  'FINANCE AND ACCOUNTING DEPT': 'F&A',
  'FINANCE ACCOUNTING DEPT': 'F&A',
  'FINANCE ACCOUNTING TAX': 'F&A',
  'FINANCE ACCOUNTING AND TAX': 'F&A',
  'FINANCE ACCOUNTING TAX DEPT': 'F&A',
  'FINANCE ACCOUNTING AND TAX DEPT': 'F&A',
  HC: 'HX',
  HRD: 'HX',
  'HUMAN CAPITAL': 'HX',
  'HUMAN CAPITAL DEPT': 'HX',
  'HUMAN CAPITAL HRD': 'HX',
  'HUMAN EXPERIENCE': 'HX',
  'HUMAN EXPERIENCE DEPT': 'HX',
  QLT: 'QR&D',
  RND: 'QR&D',
  QA: 'QR&D',
  QC: 'QR&D',
  QRND: 'QR&D',
  'QUALITY MANAGEMENT': 'QR&D',
  'RESEARCH AND DEVELOPMENT': 'QR&D',
  'QUALITY RESEARCH DEVELOPMENT': 'QR&D',
  'QUALITY RESEARCH AND DEVELOPMENT': 'QR&D',
  'QUALITY RESEARCH AND DEVELOPMENT DEPT': 'QR&D',
  'QUALITY RESEARCH DEVELOPMENT DEPT': 'QR&D',
  SCM: 'SC',
  'SUPPLY CHAIN MANAGEMENT': 'SC',
  'SUPPLY CHAIN MANAGEMENT DEPT': 'SC',
  'SUPPLY CHAIN': 'SC',
  'SUPPLY CHAIN DEPT': 'SC',
  'GENERAL AFFAIR': 'GA',
  'GENERAL AFFAIR DEPT': 'GA',
  ENGINEERING: 'ENG',
  'ENGINEERING DEPT': 'ENG',
  PROCUREMENT: 'PROC',
  'PROCUREMENT DEPT': 'PROC',
  'PURCHASE AND SALES': 'PROC',
  'PURCHASE AND SALES DEPT': 'PROC',
  'PURCHASING': 'PROC',
  'PURCHASING DEPT': 'PROC',
  PRODUKSI: 'PROD',
  PRODUCTION: 'PROD',
  'PRODUCTION DEPT': 'PROD',
  'PRODUKSI DEPT': 'PROD',
  'MANAGEMENT REPRESENTATIVE': 'MR',
  'MANAGEMENT REPRESENTATIVE DEPT': 'MR',
  'BOARD OF DIRECTORS': 'BOD',
  'BOARD OF DIRECTORS DEPT': 'BOD',
  DIREKSI: 'BOD',
  'SECRETARY AND HUMAS': 'BOD',
};

const deptScopeCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_SCOPE_CACHE_ENTRIES = 500;

function pruneDeptScopeCache() {
  const now = Date.now();
  for (const [k, v] of deptScopeCache.entries()) {
    if (!v || v.expiresAt <= now) deptScopeCache.delete(k);
  }
  while (deptScopeCache.size >= MAX_SCOPE_CACHE_ENTRIES) {
    const oldestKey = deptScopeCache.keys().next().value;
    if (oldestKey === undefined) break;
    deptScopeCache.delete(oldestKey);
  }
}

function normalizeDeptKey(value) {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/&/g, ' AND ')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

export function normalizeDepartmentCodeAlias(rawCode, rawName = '') {
  const codeUpper = String(rawCode ?? '').trim().toUpperCase();
  if (codeUpper) {
    if (DEPT_ALIAS_MAP[codeUpper]) return DEPT_ALIAS_MAP[codeUpper];
    const normCode = normalizeDeptKey(codeUpper);
    if (normCode && DEPT_ALIAS_MAP[normCode]) return DEPT_ALIAS_MAP[normCode];
    // Keep short code tokens like F&A, QR&D, GA, ENG, etc.
    if (codeUpper.length <= 8 && !codeUpper.includes(' ')) {
      return codeUpper;
    }
  }
  const normName = normalizeDeptKey(rawName || rawCode);
  if (normName && DEPT_ALIAS_MAP[normName]) {
    return DEPT_ALIAS_MAP[normName];
  }
  return codeUpper || null;
}

async function resolveDepartmentFromUpstream(req, username, groupId) {
  const cacheKey = `${username}:${groupId ?? 'none'}`;
  const cached = deptScopeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.deptCode;
  }

  const baseUrl = String(process.env.HEW_API_BASE_URL || '').replace(/\/+$/, '');
  const authHeader = req.headers?.authorization || '';
  if (!baseUrl || !authHeader) return '__UNASSIGNED__';

  const headers = {
    Accept: 'application/json',
    Authorization: authHeader,
    ...(username ? { 'x-username': String(username) } : {}),
  };

  let rawCode = '';
  let rawName = '';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(process.env.HEW_API_TIMEOUT_MS || 7000));
  try {
    const res = await fetch(`${baseUrl}/performance/access`, { method: 'GET', headers, signal: ctrl.signal });
    if (res.ok) {
      const json = await res.json().catch(() => null);
      const d = json?.data || {};
      rawCode = String(d.department_code || d.kode_dep || '').trim();
      rawName = String(d.department_name || d.nama_departemen || '').trim();
    }
  } catch {
    // fallback ke karyawan-detail
  } finally {
    clearTimeout(timer);
  }

  if (!rawCode && !rawName && username) {
    const ctrl2 = new AbortController();
    const timer2 = setTimeout(() => ctrl2.abort(), Number(process.env.HEW_API_TIMEOUT_MS || 7000));
    try {
      const res = await fetch(`${baseUrl}/karyawan-detail`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nik: username }),
        signal: ctrl2.signal,
      });
      if (res.ok) {
        const payload = await res.json().catch(() => null);
        const emp = Array.isArray(payload) ? payload[0] : (payload?.data?.[0] || payload?.data || payload);
        rawCode = String(emp?.kode_dep || emp?.department_code || '').trim();
        rawName = String(emp?.nama_departemen || emp?.department_name || '').trim();
      }
    } catch {
      // fail closed
    } finally {
      clearTimeout(timer2);
    }
  }

  const resolved = normalizeDepartmentCodeAlias(rawCode, rawName) || '__UNASSIGNED__';
  pruneDeptScopeCache();
  deptScopeCache.set(cacheKey, { deptCode: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
  return resolved;
}

export async function resolveRequestScope(req) {
  const user = req.user || {};
  const rawGroup = user.group ?? user.level_id ?? null;
  const hasGroup = rawGroup !== null && rawGroup !== undefined && rawGroup !== '';

  if (hasGroup && Number.isFinite(Number(rawGroup))) {
    const groupId = Number(rawGroup);
    if (FULL_ACCESS_GROUPS.has(groupId)) {
      return { groupId, canAccessAll: true, deptCode: null };
    }
    const explicitDept = user.dept_code ? normalizeDepartmentCodeAlias(user.dept_code) : null;
    const deptCode = explicitDept || (await resolveDepartmentFromUpstream(req, user.username, groupId));
    return { groupId, canAccessAll: false, deptCode };
  }

  if (user.role && ADMIN_ROLE_ALLOWLIST.has(String(user.role))) {
    return { groupId: null, canAccessAll: true, deptCode: null };
  }

  const explicitDept = user.dept_code ? normalizeDepartmentCodeAlias(user.dept_code) : null;
  return {
    groupId: null,
    canAccessAll: false,
    deptCode: explicitDept || '__UNASSIGNED__',
  };
}

export async function attachBscScope(req, _res, next) {
  try {
    req.bscScope = await resolveRequestScope(req);
    return next();
  } catch (err) {
    return next(err);
  }
}

export async function requireFullBscAccess(req, res, next) {
  try {
    if (!req.bscScope) {
      req.bscScope = await resolveRequestScope(req);
    }
    if (!req.bscScope.canAccessAll) {
      return res.status(403).json({
        status: false,
        code: 'FORBIDDEN',
        message: 'Akses ditolak: hanya group berwenang (1, 12, 19, 31) yang diizinkan.',
      });
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

export function canManageFinanceData(scope) {
  if (!scope) return false;
  if (scope.canAccessAll) return true;
  const dept = String(scope.deptCode || '').trim().toUpperCase();
  return dept === 'F&A' || dept === 'FAT';
}

export function createRequireFinanceManageAccess(
  message = 'Akses ditolak: hanya departemen Finance (F&A) atau admin berwenang yang diizinkan.',
) {
  return async function requireFinanceAccessMiddleware(req, res, next) {
    try {
      if (!req.bscScope) {
        req.bscScope = await resolveRequestScope(req);
      }
      if (!canManageFinanceData(req.bscScope)) {
        return res.status(403).json({
          status: false,
          code: 'FORBIDDEN',
          message,
        });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export const requireFinanceManageAccess = createRequireFinanceManageAccess(
  'Akses ditolak: hanya departemen Finance (F&A) atau admin berwenang yang diizinkan untuk aksi ini.',
);

export async function recordAuditLog({
  req = null,
  action,
  entityType,
  entityId = null,
  period = null,
  summary = null,
  before = null,
  after = null,
}) {
  try {
    const actorUsername = String(req?.user?.username || 'system');
    const actorGroup = req?.bscScope?.groupId ?? null;
    const actorDept = req?.bscScope?.deptCode ?? (req?.bscScope?.canAccessAll ? 'ALL' : null);

    await pool.query(
      `INSERT INTO audit_logs
         (actor_username, actor_group, actor_dept, action, entity_type, entity_id, period, summary, before_json, after_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        actorUsername,
        actorGroup,
        actorDept,
        action,
        entityType,
        entityId !== null && entityId !== undefined ? String(entityId) : null,
        period,
        summary,
        before !== null && before !== undefined ? JSON.stringify(before) : null,
        after !== null && after !== undefined ? JSON.stringify(after) : null,
      ],
    );
  } catch (err) {
    console.warn('[audit_logs write warning]', err.message);
  }
}
