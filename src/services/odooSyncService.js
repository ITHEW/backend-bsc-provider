import pool from '../db/pool.js';
import { calculateAchievement, compute19RatiosFromSnapshots } from './scoringService.js';
import { loginHewMain } from './hewMainSyncService.js';

const LABOR_COA_CODES = new Set([
  '51100200', '51100301', '51100302', '51100303', '51100304', '51100306', '51100307', '51100310', '51100312',
  '61100102', '61100103', '61100104', '61100105', '61100106', '61100107', '61100108', '61100109', '61100110',
  '61100112', '61100114', '61100117', '61100118', '61100119', '61100122', '61100124', '61100125',
]);

function periodDateRange(period) {
  const [y, m] = period.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return {
    year: y,
    month: m,
    dateFrom: `${period}-01`,
    dateTo: `${period}-${String(lastDay).padStart(2, '0')}`,
  };
}

function accountAmount(acc) {
  return Number(acc?.amount ?? acc?.balance ?? acc?.raw_balance ?? 0);
}

/**
 * Memetakan struktur response asli Odoo 18 API (pnl & balance-sheet)
 * menjadi daftar snapshot CoA standar BSC + ringkasan revenue & labor cost.
 */
export function mapOdooResponsesToCoa({ pnlData = {}, bsData = {}, period }) {
  const pnl = pnlData?.summary || {};
  const bs = bsData?.summary || {};
  const bsAccounts = Array.isArray(bsData?.accounts) ? bsData.accounts : [];
  const pnlAccounts = Array.isArray(pnlData?.accounts) ? pnlData.accounts : [];
  const pnlPeriods = Array.isArray(pnlData?.periods) ? pnlData.periods : [];

  const sumBsCategory = (cats) =>
    bsAccounts
      .filter((a) => cats.includes(String(a?.category || '').toLowerCase()))
      .reduce((acc, a) => acc + Math.abs(accountAmount(a)), 0);

  const inventoryFromAccounts = bsAccounts
    .filter((a) => {
      const cat = String(a?.category || '').toLowerCase();
      const name = String(a?.name || '').toLowerCase();
      const code = String(a?.code || '');
      return (
        cat === 'inventory' ||
        name.includes('persediaan') ||
        name.includes('inventory') ||
        code.startsWith('1130') ||
        code.startsWith('1-13') ||
        code.startsWith('1103')
      );
    })
    .reduce((acc, a) => acc + Math.abs(accountAmount(a)), 0);

  const cashVal = Number(bs.cash_and_bank ?? bs.cash ?? sumBsCategory(['cash_and_bank']));
  const receivablesVal = Number(bs.accounts_receivable ?? bs.receivables ?? sumBsCategory(['receivables']));
  const inventoryVal = Number(bs.inventory ?? inventoryFromAccounts);
  const fixedAssetsVal = Number(
    bs.fixed_assets ??
      bs.non_current_assets ??
      (sumBsCategory(['fixed_assets', 'non_current_assets']) ||
        Math.max(0, Number(bs.total_assets || 0) - Number(bs.current_assets || 0))),
  );
  const currentLiabilitiesVal = Number(
    bs.current_liabilities ?? (sumBsCategory(['payables', 'current_liabilities', 'credit_card']) || 0),
  );
  const longTermLiabilitiesVal = Number(
    bs.non_current_liabilities ??
      Math.max(0, Number(bs.total_liabilities || 0) - currentLiabilitiesVal),
  );
  const equityVal = Number(bs.total_equity ?? sumBsCategory(['equity', 'current_year_earnings_account']));

  const salesVal = Number(pnl.revenue ?? pnl.total_revenue ?? 0);
  const hppVal = Number(pnl.cost_of_revenue ?? pnl.cogs ?? pnl.hpp ?? 0);
  const opexVal = Number(pnl.operating_expense ?? pnl.operating_expenses ?? pnl.opex ?? 0);
  const depreciationVal = Number(pnl.depreciation ?? 0);
  const otherIncomeVal = Number(pnl.other_income ?? 0);

  const laborCostFromPnl = pnlAccounts
    .filter((a) => LABOR_COA_CODES.has(String(a?.code || '').trim()))
    .reduce((acc, a) => acc + Math.abs(accountAmount(a)), 0);

  const matchedMonthRow = pnlPeriods.find((p) => String(p?.period || '') === period);
  const periodRevenue = matchedMonthRow ? Number(matchedMonthRow.revenue || 0) : salesVal;
  const ytdRevenue = pnlPeriods.length
    ? pnlPeriods
        .filter((p) => String(p?.period || '') <= period && String(p?.period || '').startsWith(period.slice(0, 4)))
        .reduce((sum, p) => sum + Number(p?.revenue || 0), 0)
    : salesVal;

  return {
    periodRevenue,
    ytdRevenue,
    laborCostFromPnl,
    coaEntries: [
      { coa_code: '1101', coa_name: 'Kas & Bank Utama', coa_group: 'Aktiva Lancar', amount_idr: cashVal },
      { coa_code: '1102', coa_name: 'Piutang Usaha', coa_group: 'Aktiva Lancar', amount_idr: receivablesVal },
      { coa_code: '1103', coa_name: 'Persediaan Bahan Baku & Jadi', coa_group: 'Aktiva Lancar', amount_idr: inventoryVal },
      { coa_code: '1201', coa_name: 'Aset Tetap Pabrik & Mesin', coa_group: 'Aktiva Tidak Lancar', amount_idr: fixedAssetsVal },
      { coa_code: '2101', coa_name: 'Utang Usaha & Kewajiban Lancar', coa_group: 'Kewajiban Lancar', amount_idr: currentLiabilitiesVal },
      { coa_code: '2201', coa_name: 'Kewajiban Jangka Panjang', coa_group: 'Kewajiban Tidak Lancar', amount_idr: longTermLiabilitiesVal },
      { coa_code: '3101', coa_name: 'Modal Saham & Ekuitas Bersih', coa_group: 'Ekuitas', amount_idr: equityVal },
      { coa_code: '4101', coa_name: 'Penjualan Produk Herbal & Farmasi', coa_group: 'Pendapatan Operasional', amount_idr: salesVal },
      { coa_code: '5101', coa_name: 'Harga Pokok Penjualan (HPP)', coa_group: 'Beban Pokok', amount_idr: hppVal },
      { coa_code: '6101', coa_name: 'Beban Operasional & Distribusi', coa_group: 'Beban Usaha', amount_idr: opexVal },
      { coa_code: '6102', coa_name: 'Beban Penyusutan (Odoo)', coa_group: 'Beban Usaha', amount_idr: depreciationVal },
      { coa_code: '8110', coa_name: 'Pendapatan Lain-lain (Odoo)', coa_group: 'Pendapatan Lain', amount_idr: otherIncomeVal },
    ],
  };
}

/**
 * Menarik data P&L dan Balance Sheet dari Odoo API (atau menggunakan payload override manual),
 * serta target revenue Finance Monitoring & FTE HRIS, lalu menghitung ulang 19 rasio keuangan.
 */
export async function syncOdooAndRecalculate({
  period,
  authHeader = '',
  manualCoa = null,
  approve = false,
  approvedBy = null,
}) {
  let coaEntries = [];
  let sourceRef = 'MANUAL_SNAPSHOT';
  let monthlyTargetIdr = null;
  let ytdTargetIdr = null;
  let ytdRevenue = null;
  let realFteCount = null;
  let laborCostIdr = 0;

  if (Array.isArray(manualCoa) && manualCoa.length > 0) {
    coaEntries = manualCoa;
    sourceRef = 'MANUAL_COA_INPUT';
  } else {
    const baseRoot = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
    const odooBase = String(process.env.ODOO_API_URL || `${baseRoot}/odoo/api`).replace(/\/+$/, '');
    const timeoutMs = Number(process.env.ODOO_API_TIMEOUT_MS || 15000);
    const { year, month, dateFrom, dateTo } = periodDateRange(period);

    let bearer = authHeader;
    if (!bearer && process.env.HEW_API_USERNAME && process.env.HEW_API_PASSWORD) {
      const token = await loginHewMain({
        baseUrl: baseRoot,
        username: process.env.HEW_API_USERNAME,
        password: process.env.HEW_API_PASSWORD,
        timeoutMs,
      });
      bearer = `Bearer ${token}`;
    }

    const headers = { Accept: 'application/json' };
    if (bearer) headers.Authorization = bearer;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const qsMonth = new URLSearchParams({ date_from: dateFrom, date_to: dateTo, period: 'monthly' });
      const qsYtd = new URLSearchParams({ date_from: `${year}-01-01`, date_to: dateTo, period: 'monthly' });

      const [pnlRes, bsRes, pnlYtdRes, finCfgRes, empRes, scRes] = await Promise.all([
        fetch(`${odooBase}/accounts/profit-loss?${qsMonth}`, { headers, signal: controller.signal }),
        fetch(`${odooBase}/accounts/balance-sheet?${qsMonth}`, { headers, signal: controller.signal }),
        fetch(`${odooBase}/accounts/profit-loss?${qsYtd}`, { headers, signal: controller.signal }).catch(() => null),
        fetch(`${baseRoot}/finance-monitor/config?year=${year}`, { headers, signal: controller.signal }).catch(() => null),
        fetch(`${baseRoot}/hr/employees?current_status=1&limit=1`, { headers, signal: controller.signal }).catch(() => null),
        fetch(`${baseRoot}/performance/finance-ratio-scorecard?year=${year}&period_type=MONTHLY&month=${month}`, { headers, signal: controller.signal }).catch(() => null),
      ]);

      if (!pnlRes.ok || !bsRes.ok) {
        throw new Error(`Odoo API merespons HTTP ${pnlRes.status}/${bsRes.status}`);
      }

      const [pnlJson, bsJson] = await Promise.all([pnlRes.json(), bsRes.json()]);
      const mapped = mapOdooResponsesToCoa({
        pnlData: pnlJson?.data || {},
        bsData: bsJson?.data || {},
        period,
      });

      coaEntries = mapped.coaEntries;
      ytdRevenue = mapped.ytdRevenue;
      laborCostIdr = mapped.laborCostFromPnl || 0;

      // Ambil YTD Revenue akurat Jan..bulan aktif
      if (pnlYtdRes && pnlYtdRes.ok) {
        const ytdJson = await pnlYtdRes.json().catch(() => null);
        const ytdPeriods = Array.isArray(ytdJson?.data?.periods) ? ytdJson.data.periods : [];
        if (ytdPeriods.length) {
          ytdRevenue = ytdPeriods
            .filter((p) => String(p?.period || '') <= period && String(p?.period || '').startsWith(String(year)))
            .reduce((sum, p) => sum + Number(p?.revenue || 0), 0);
        } else if (ytdJson?.data?.summary?.revenue) {
          ytdRevenue = Number(ytdJson.data.summary.revenue);
        }
      }

      // Ambil target bulanan & YTD resmi dari Finance Monitoring /finance-monitor/config
      if (finCfgRes && finCfgRes.ok) {
        const cfgJson = await finCfgRes.json().catch(() => null);
        const revTargets = Array.isArray(cfgJson?.data?.revenue_targets) ? cfgJson.data.revenue_targets : [];
        const matchedTarget = revTargets.find((r) => String(r.period_key) === period);
        if (matchedTarget && Number(matchedTarget.target_value) > 0) {
          monthlyTargetIdr = Number(matchedTarget.target_value);
        }
        const ytdTargetSum = revTargets
          .filter((r) => /^\d{4}-\d{2}$/.test(String(r.period_key || '')) && String(r.period_key) <= period)
          .reduce((sum, r) => sum + Number(r.target_value || 0), 0);
        if (ytdTargetSum > 0) {
          ytdTargetIdr = ytdTargetSum;
        }
      }

      // Ambil FTE karyawan real dari scorecard REVENUE_PER_EMPLOYEE atau /hr/employees
      if (scRes && scRes.ok) {
        const scJson = await scRes.json().catch(() => null);
        const items = Array.isArray(scJson?.data?.items) ? scJson.data.items : [];
        const empMetric = items.find((i) => i.metric_code === 'REVENUE_PER_EMPLOYEE');
        const salesIdr = Number(pnlJson?.data?.summary?.revenue || 0);
        if (empMetric?.actual && Number(empMetric.actual) > 0 && salesIdr > 0) {
          realFteCount = Math.round(salesIdr / Number(empMetric.actual));
        }
      }
      if (!realFteCount && empRes && empRes.ok) {
        const empJson = await empRes.json().catch(() => null);
        const totalEmp = Number(empJson?.pagination?.total || 0);
        if (totalEmp > 0) realFteCount = totalEmp;
      }

      sourceRef = `ODOO_${dateFrom}_${dateTo}`;
    } finally {
      clearTimeout(timeout);
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    for (const row of coaEntries) {
      await conn.query(
        `INSERT INTO finance_coa_snapshots (period, coa_code, coa_name, coa_group, amount_idr, source_ref, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE
           coa_name = VALUES(coa_name),
           coa_group = VALUES(coa_group),
           amount_idr = VALUES(amount_idr),
           source_ref = VALUES(source_ref),
           synced_at = NOW()`,
        [period, row.coa_code, row.coa_name, row.coa_group, Number(row.amount_idr || 0), sourceRef],
      );
    }

    // Update workforce real jika ditarik dari Odoo/HRIS live
    if (!manualCoa && (realFteCount > 0 || laborCostIdr > 0)) {
      const [[existingWf]] = await conn.query('SELECT * FROM hris_workforce_metrics WHERE period = ? LIMIT 1', [period]);
      const nextFte = realFteCount || Number(existingWf?.fte_count || 195);
      const nextHours = nextFte * 160;
      const nextPayroll = laborCostIdr > 100_000_000
        ? laborCostIdr
        : Number(existingWf?.payroll_expense_idr || (nextFte * 7_000_000));

      await conn.query(
        `INSERT INTO hris_workforce_metrics (period, fte_count, effective_work_hours, payroll_expense_idr, source_system, updated_by)
         VALUES (?, ?, ?, ?, 'ODOO_HRIS_LIVE', ?)
         ON DUPLICATE KEY UPDATE
           fte_count = VALUES(fte_count),
           effective_work_hours = VALUES(effective_work_hours),
           payroll_expense_idr = VALUES(payroll_expense_idr),
           source_system = 'ODOO_HRIS_LIVE',
           updated_by = VALUES(updated_by)`,
        [period, nextFte, nextHours, nextPayroll, approvedBy || 'odoo-live-sync'],
      );
    }

    const result = await recalculateRatiosForPeriod(conn, period, {
      approve,
      approvedBy,
      monthlyTargetIdr,
      ytdTargetIdr,
      ytdRevenue,
    });

    await conn.query(
      `INSERT INTO sync_logs (direction, domain, period, idempotency_key, status, records_count, message)
       VALUES ('INBOUND_ODOO', 'FINANCE', ?, ?, 'SUCCESS', ?, ?)`,
      [
        period,
        `ODOO-FIN-${period}-${Date.now()}`,
        coaEntries.length,
        `Sinkronisasi live CoA Odoo (${sourceRef}) & Finance Monitoring periode ${period} selesai.`,
      ],
    );

    await conn.commit();
    return { period, sourceRef, coaCount: coaEntries.length, ytdRevenue, monthlyTargetIdr, ytdTargetIdr, realFteCount, laborCostIdr, ...result };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export async function recalculateRatiosForPeriod(
  conn,
  period,
  { approve = false, approvedBy = null, monthlyTargetIdr = null, ytdTargetIdr = null, ytdRevenue = null } = {},
) {
  const [coaRows] = await conn.query('SELECT coa_code, amount_idr FROM finance_coa_snapshots WHERE period = ?', [period]);
  const coaMap = {};
  for (const r of coaRows) {
    coaMap[r.coa_code] = Number(r.amount_idr || 0);
  }

  const [wfRows] = await conn.query('SELECT * FROM hris_workforce_metrics WHERE period = ? LIMIT 1', [period]);
  const workforce = wfRows[0] || { fte_count: 0, effective_work_hours: 0, payroll_expense_idr: 0 };

  const computed = compute19RatiosFromSnapshots({ coaMap, workforce });
  const [configs] = await conn.query('SELECT * FROM finance_ratio_configs WHERE is_active = 1');

  const salesIdr = Number(coaMap['4101'] ?? 0);
  if (salesIdr > 0) {
    const [y, m] = period.split('-').map(Number);
    await conn.query(
      `INSERT INTO periods (period, year, month, status, revenue_target_idr, revenue_actual_idr, revenue_ytd_target_idr, revenue_ytd_actual_idr)
       VALUES (?, ?, ?, 'OPEN', COALESCE(?, 10833333333), ?, COALESCE(?, 10833333333 * ?), COALESCE(?, ?))
       ON DUPLICATE KEY UPDATE
         revenue_target_idr = COALESCE(?, revenue_target_idr),
         revenue_actual_idr = VALUES(revenue_actual_idr),
         revenue_ytd_target_idr = COALESCE(?, revenue_ytd_target_idr),
         revenue_ytd_actual_idr = COALESCE(?, revenue_ytd_actual_idr)`,
      [
        period,
        y,
        m,
        monthlyTargetIdr,
        salesIdr,
        ytdTargetIdr,
        m,
        ytdRevenue,
        salesIdr,
        monthlyTargetIdr,
        ytdTargetIdr,
        ytdRevenue,
      ],
    );
  }

  let updatedCount = 0;
  for (const cfg of configs) {
    const metric = computed[cfg.ratio_code] || { actual: 0, numerator: 0, denominator: 0 };
    const target = Number(cfg.default_target || 0);
    const { achievement_pct, status } = calculateAchievement({
      polarity: cfg.polarity,
      target,
      actual: metric.actual,
      targetMin: cfg.target_min,
      targetMax: cfg.target_max,
    });

    await conn.query(
      `INSERT INTO finance_ratio_snapshots
         (period, period_type, ratio_code, target, actual, achievement_pct, status, numerator_val, denominator_val, approval_status, approved_by, approved_at)
       VALUES (?, 'MONTHLY', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         target = VALUES(target),
         actual = VALUES(actual),
         achievement_pct = VALUES(achievement_pct),
         status = VALUES(status),
         numerator_val = VALUES(numerator_val),
         denominator_val = VALUES(denominator_val),
         approval_status = IF(? = 1, 'APPROVED', approval_status),
         approved_by = IF(? = 1, ?, approved_by),
         approved_at = IF(? = 1, NOW(), approved_at)`,
      [
        period,
        cfg.ratio_code,
        target,
        metric.actual,
        achievement_pct,
        status,
        metric.numerator,
        metric.denominator,
        approve ? 'APPROVED' : 'DRAFT',
        approve ? approvedBy : null,
        approve ? new Date() : null,
        approve ? 1 : 0,
        approve ? 1 : 0,
        approvedBy,
        approve ? 1 : 0,
      ],
    );
    updatedCount++;
  }

  return { ratiosUpdated: updatedCount };
}
