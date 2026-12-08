import { Router } from 'express';
import pool from '../db/pool.js';
import { requireJwtAuth } from '../middleware/jwtAuth.js';
import { calculateAchievement } from '../services/scoringService.js';
import { recalculateRatiosForPeriod, syncOdooAndRecalculate } from '../services/odooSyncService.js';

const router = Router();
router.use(requireJwtAuth);

function resolvePeriod(rawPeriod) {
  if (rawPeriod && /^\d{4}-\d{2}$/.test(rawPeriod)) return rawPeriod;
  return '2026-10';
}

const FORMULA_BY_RATIO = {
  GPM: 'PNL_GROSS_MARGIN',
  NPM: 'PNL_NET_MARGIN',
  ROA: 'NET_PROFIT_OVER_ASSETS',
  ROE: 'NET_PROFIT_OVER_EQUITY',
  CR: 'CURRENT_ASSETS_OVER_CURRENT_LIABILITIES',
  DER: 'LIABILITIES_OVER_EQUITY',
};

const GROUP_CODE_MAP = {
  Profitabilitas: 'PROFITABILITY',
  Likuiditas: 'LIQUIDITY',
  Solvabilitas: 'SOLVENCY',
  Aktivitas: 'ACTIVITY',
  Produktivitas: 'PRODUCTIVITY',
};

async function buildConfigPayload(year) {
  const [periodRows] = await pool.query('SELECT * FROM periods WHERE year = ? ORDER BY month ASC', [year]);
  const [ratioRows] = await pool.query('SELECT * FROM finance_ratio_configs WHERE is_active = 1 ORDER BY id');

  const revenueTargets = periodRows.map((p) => ({
    period_key: p.period,
    target_value: Number(p.revenue_target_idr || 0),
  }));

  const annualSum = revenueTargets.reduce((sum, r) => sum + r.target_value, 0);
  if (annualSum > 0) {
    revenueTargets.unshift({ period_key: 'ANNUAL', target_value: annualSum });
  }

  const ratios = ratioRows.map((r) => ({
    ratio_code: r.ratio_code,
    ratio_name: r.ratio_name,
    category: r.category,
    group_code: GROUP_CODE_MAP[r.category] || 'PROFITABILITY',
    formula_code: FORMULA_BY_RATIO[r.ratio_code] || r.ratio_code,
    unit_type: r.unit === '%' ? 'PERCENT' : 'RATIO',
    evaluation_mode: r.polarity === 'Turun' ? 'MAX' : r.polarity === 'Rentang' ? 'RANGE' : 'MIN',
    target_value: Number(r.default_target || 0),
    healthy_min: r.target_min !== null ? Number(r.target_min) : null,
    healthy_max: r.target_max !== null ? Number(r.target_max) : null,
    warning_tolerance_percent: 15,
    ratio_weight_pts: Number(r.ratio_weight_pts || 0),
  }));

  return { year, revenue_targets: revenueTargets, ratios };
}

router.get('/access', (req, res) => {
  res.json({
    status: true,
    data: {
      username: req.user?.username || 'unknown',
      role: req.user?.role || req.user?.user_group || 'USER',
      can_manage: true,
      can_manage_finance_monitor_settings: true,
    },
  });
});

router.get('/config', async (req, res, next) => {
  try {
    const year = Number(req.query.year || 2026);
    const data = await buildConfigPayload(year);
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

router.put('/ratio-targets/:year/:code', async (req, res, next) => {
  try {
    const year = Number(req.params.year || 2026);
    const ratioCode = String(req.params.code || '').toUpperCase();
    const { evaluation_mode, target_value, healthy_min, healthy_max } = req.body || {};

    const polarity =
      String(evaluation_mode || '').toUpperCase() === 'MAX'
        ? 'Turun'
        : String(evaluation_mode || '').toUpperCase() === 'RANGE'
          ? 'Rentang'
          : 'Naik';

    await pool.query(
      `UPDATE finance_ratio_configs
       SET polarity = ?,
           default_target = COALESCE(?, default_target),
           target_min = ?,
           target_max = ?
       WHERE ratio_code = ?`,
      [
        polarity,
        target_value !== undefined && target_value !== '' ? Number(target_value) : null,
        healthy_min !== undefined && healthy_min !== '' ? Number(healthy_min) : null,
        healthy_max !== undefined && healthy_max !== '' ? Number(healthy_max) : null,
        ratioCode,
      ],
    );

    const data = await buildConfigPayload(year);
    res.json({ status: true, data, message: `Target rasio ${ratioCode} berhasil diperbarui.` });
  } catch (err) {
    next(err);
  }
});

router.put('/revenue-targets/:year/:periodKey', async (req, res, next) => {
  try {
    const year = Number(req.params.year || 2026);
    const periodKey = String(req.params.periodKey || '').toUpperCase();
    const targetVal = Number(req.body?.target_value || 0);

    if (periodKey === 'ANNUAL') {
      const monthlyShare = Math.round(targetVal / 12);
      for (let m = 1; m <= 12; m++) {
        const periodStr = `${year}-${String(m).padStart(2, '0')}`;
        await pool.query(
          `INSERT INTO periods (period, year, month, status, revenue_target_idr)
           VALUES (?, ?, ?, 'OPEN', ?)
           ON DUPLICATE KEY UPDATE revenue_target_idr = VALUES(revenue_target_idr)`,
          [periodStr, year, m, monthlyShare],
        );
      }
    } else if (/^\d{4}-\d{2}$/.test(periodKey)) {
      const [y, m] = periodKey.split('-').map(Number);
      await pool.query(
        `INSERT INTO periods (period, year, month, status, revenue_target_idr)
         VALUES (?, ?, ?, 'OPEN', ?)
         ON DUPLICATE KEY UPDATE revenue_target_idr = VALUES(revenue_target_idr)`,
        [periodKey, y, m, targetVal],
      );
    }

    const data = await buildConfigPayload(year);
    res.json({ status: true, data, message: `Target revenue ${periodKey} disimpan.` });
  } catch (err) {
    next(err);
  }
});

router.put('/config/:ratioCode', async (req, res, next) => {
  try {
    const ratioCode = String(req.params.ratioCode || '').toUpperCase();
    const { default_target, polarity, ratio_weight_pts, target_min, target_max } = req.body || {};

    const [existing] = await pool.query('SELECT * FROM finance_ratio_configs WHERE ratio_code = ?', [ratioCode]);
    if (!existing.length) {
      return res.status(404).json({ status: false, message: `Rasio ${ratioCode} tidak ditemukan.` });
    }

    await pool.query(
      `UPDATE finance_ratio_configs
       SET default_target = COALESCE(?, default_target),
           polarity = COALESCE(?, polarity),
           ratio_weight_pts = COALESCE(?, ratio_weight_pts),
           target_min = COALESCE(?, target_min),
           target_max = COALESCE(?, target_max)
       WHERE ratio_code = ?`,
      [default_target ?? null, polarity ?? null, ratio_weight_pts ?? null, target_min ?? null, target_max ?? null, ratioCode],
    );

    const [updated] = await pool.query('SELECT * FROM finance_ratio_configs WHERE ratio_code = ?', [ratioCode]);
    res.json({ status: true, data: updated[0], message: `Konfigurasi rasio ${ratioCode} diperbarui.` });
  } catch (err) {
    next(err);
  }
});

router.get('/dashboard', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.query.period);
    const [periodRows] = await pool.query('SELECT * FROM periods WHERE period = ? LIMIT 1', [period]);
    const [coaRows] = await pool.query('SELECT * FROM finance_coa_snapshots WHERE period = ? ORDER BY coa_code', [period]);
    const [ratioRows] = await pool.query(
      `SELECT c.ratio_code, c.ratio_name, c.category, c.category_weight_pct, c.ratio_weight_pts, c.polarity, c.unit,
              s.target, s.actual, s.achievement_pct, s.status, s.approval_status
       FROM finance_ratio_configs c
       LEFT JOIN finance_ratio_snapshots s
         ON s.ratio_code = c.ratio_code AND s.period = ? AND s.period_type = 'MONTHLY'
       WHERE c.is_active = 1
       ORDER BY c.id`,
      [period],
    );

    res.json({
      status: true,
      data: {
        period,
        period_info: periodRows[0] || null,
        coa_snapshots: coaRows,
        ratios: ratioRows,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/revenue', async (req, res, next) => {
  try {
    const year = Number(req.query.year || 2026);
    const [rows] = await pool.query('SELECT * FROM periods WHERE year = ? ORDER BY month ASC', [year]);
    res.json({ status: true, data: { year, periods: rows } });
  } catch (err) {
    next(err);
  }
});

router.put('/revenue', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.body?.period);
    const [existing] = await pool.query('SELECT * FROM periods WHERE period = ? LIMIT 1', [period]);
    if (existing[0]?.status === 'CLOSED') {
      return res.status(409).json({ status: false, message: `Periode ${period} sudah CLOSED.` });
    }

    const [y, m] = period.split('-').map(Number);
    const {
      revenue_target_idr = 0,
      revenue_actual_idr = 0,
      revenue_ytd_target_idr = 0,
      revenue_ytd_actual_idr = 0,
    } = req.body || {};

    await pool.query(
      `INSERT INTO periods (period, year, month, status, revenue_target_idr, revenue_actual_idr, revenue_ytd_target_idr, revenue_ytd_actual_idr)
       VALUES (?, ?, ?, 'OPEN', ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         revenue_target_idr = VALUES(revenue_target_idr),
         revenue_actual_idr = VALUES(revenue_actual_idr),
         revenue_ytd_target_idr = VALUES(revenue_ytd_target_idr),
         revenue_ytd_actual_idr = VALUES(revenue_ytd_actual_idr)`,
      [period, y, m, revenue_target_idr, revenue_actual_idr, revenue_ytd_target_idr, revenue_ytd_actual_idr],
    );

    const [updated] = await pool.query('SELECT * FROM periods WHERE period = ? LIMIT 1', [period]);
    res.json({ status: true, data: updated[0], message: `Revenue periode ${period} disimpan.` });
  } catch (err) {
    next(err);
  }
});

router.post('/sync-odoo', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.body?.period || req.query.period);
    const [periodRows] = await pool.query('SELECT status FROM periods WHERE period = ? LIMIT 1', [period]);
    if (periodRows[0]?.status === 'CLOSED') {
      return res.status(409).json({ status: false, message: `Periode ${period} berstatus CLOSED.` });
    }

    const result = await syncOdooAndRecalculate({
      period,
      authHeader: req.headers.authorization || '',
      manualCoa: req.body?.coa_entries || null,
      approve: Boolean(req.body?.approve),
      approvedBy: req.user?.username || 'system',
    });

    res.json({ status: true, data: result, message: `Sinkronisasi Odoo & kalkulasi rasio periode ${period} berhasil.` });
  } catch (err) {
    next(err);
  }
});

router.get('/ratios', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.query.period);
    const periodType = String(req.query.period_type || 'MONTHLY').toUpperCase() === 'YTD' ? 'YTD' : 'MONTHLY';
    const category = req.query.category ? String(req.query.category) : '';
    const status = req.query.status ? String(req.query.status) : '';
    const search = req.query.search ? String(req.query.search).toLowerCase() : '';

    const [rows] = await pool.query(
      `SELECT c.*, s.target, s.actual, s.achievement_pct, s.status, s.numerator_val, s.denominator_val, s.approval_status
       FROM finance_ratio_configs c
       LEFT JOIN finance_ratio_snapshots s
         ON s.ratio_code = c.ratio_code AND s.period = ? AND s.period_type = ?
       WHERE c.is_active = 1
       ORDER BY c.id`,
      [period, periodType],
    );

    const filtered = rows.filter((r) => {
      if (category && category !== 'ALL' && r.category.toUpperCase() !== category.toUpperCase()) return false;
      if (status && status !== 'ALL' && String(r.status || '') !== status) return false;
      if (search && !`${r.ratio_code} ${r.ratio_name} ${r.category}`.toLowerCase().includes(search)) return false;
      return true;
    });

    res.json({ status: true, data: { period, period_type: periodType, items: filtered } });
  } catch (err) {
    next(err);
  }
});

router.get('/ratios/:ratioCode', async (req, res, next) => {
  try {
    const ratioCode = String(req.params.ratioCode || '').toUpperCase();
    const period = resolvePeriod(req.query.period);

    const [cfgRows] = await pool.query('SELECT * FROM finance_ratio_configs WHERE ratio_code = ? LIMIT 1', [ratioCode]);
    if (!cfgRows.length) {
      return res.status(404).json({ status: false, message: `Rasio ${ratioCode} tidak ditemukan.` });
    }

    const [snapRows] = await pool.query(
      'SELECT * FROM finance_ratio_snapshots WHERE ratio_code = ? AND period = ? AND period_type = "MONTHLY" LIMIT 1',
      [ratioCode, period],
    );
    const [historyRows] = await pool.query(
      'SELECT period, target, actual, achievement_pct, status FROM finance_ratio_snapshots WHERE ratio_code = ? AND period_type = "MONTHLY" ORDER BY period DESC LIMIT 12',
      [ratioCode],
    );

    res.json({
      status: true,
      data: {
        config: cfgRows[0],
        current: snapRows[0] || null,
        history: historyRows.reverse(),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.put('/ratios/:ratioCode', async (req, res, next) => {
  try {
    const ratioCode = String(req.params.ratioCode || '').toUpperCase();
    const period = resolvePeriod(req.body?.period);

    const [periodRows] = await pool.query('SELECT status FROM periods WHERE period = ? LIMIT 1', [period]);
    if (periodRows[0]?.status === 'CLOSED') {
      return res.status(409).json({ status: false, message: `Periode ${period} sudah CLOSED.` });
    }

    const [cfgRows] = await pool.query('SELECT * FROM finance_ratio_configs WHERE ratio_code = ? LIMIT 1', [ratioCode]);
    if (!cfgRows.length) {
      return res.status(404).json({ status: false, message: `Rasio ${ratioCode} tidak ditemukan.` });
    }

    const cfg = cfgRows[0];
    const target = Number(req.body?.target ?? cfg.default_target);
    const actual = Number(req.body?.actual ?? 0);
    const { achievement_pct, status } = calculateAchievement({
      polarity: cfg.polarity,
      target,
      actual,
      targetMin: cfg.target_min,
      targetMax: cfg.target_max,
    });

    await pool.query(
      `INSERT INTO finance_ratio_snapshots (period, period_type, ratio_code, target, actual, achievement_pct, status, approval_status)
       VALUES (?, 'MONTHLY', ?, ?, ?, ?, ?, 'DRAFT')
       ON DUPLICATE KEY UPDATE
         target = VALUES(target),
         actual = VALUES(actual),
         achievement_pct = VALUES(achievement_pct),
         status = VALUES(status),
         approval_status = 'DRAFT'`,
      [period, ratioCode, target, actual, achievement_pct, status],
    );

    res.json({
      status: true,
      data: { period, ratio_code: ratioCode, target, actual, achievement_pct, status },
      message: `Rasio ${ratioCode} periode ${period} diperbarui.`,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/approve', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.body?.period);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [snaps] = await conn.query('SELECT COUNT(*) AS cnt FROM finance_ratio_snapshots WHERE period = ?', [period]);
      if (Number(snaps[0].cnt) === 0) {
        await recalculateRatiosForPeriod(conn, period, { approve: true, approvedBy: req.user?.username });
      } else {
        await conn.query(
          `UPDATE finance_ratio_snapshots
           SET approval_status = 'APPROVED', approved_by = ?, approved_at = NOW()
           WHERE period = ?`,
          [req.user?.username || 'finance-approver', period],
        );
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    res.json({ status: true, message: `Data Finance Monitoring periode ${period} telah disetujui (APPROVED) dan siap disinkronkan ke BSC.` });
  } catch (err) {
    next(err);
  }
});

export default router;
