import { Router } from 'express';
import pool from '../db/pool.js';
import { requireJwtAuth } from '../middleware/jwtAuth.js';
import { calculateAchievement } from '../services/scoringService.js';

const router = Router();
router.use(requireJwtAuth);

function mapUnitCode(unit, ratioCode) {
  if (ratioCode === 'PROD_EMP') return 'IDR_PER_EMPLOYEE';
  if (ratioCode === 'PROD_HR') return 'IDR_PER_HOUR';
  if (unit === '%') return 'PERCENT';
  if (unit === 'x') return 'TIMES';
  if (unit === 'hari') return 'DAYS';
  return 'NUMBER';
}

function mapCategoryCode(category) {
  return String(category || 'PROFITABILITAS').toUpperCase();
}

function mapHealthCode(status, hasSnapshot) {
  if (!hasSnapshot) return 'PENDING';
  if (status === 'Tercapai') return 'GOOD';
  if (status === 'Waspada') return 'WARNING';
  return 'ATTENTION';
}

/**
 * Adapter 100% kompatibel dengan FinancialRatios.view.js di frontend-hew
 */
router.get('/finance-ratio-scorecard', async (req, res, next) => {
  try {
    const year = Number(req.query.year || 2026);
    const month = Number(req.query.month || 10);
    const periodType = String(req.query.period_type || 'MONTHLY').toUpperCase();
    const period = `${year}-${String(month).padStart(2, '0')}`;

    const [configs] = await pool.query('SELECT * FROM finance_ratio_configs WHERE is_active = 1 ORDER BY id');
    const [snaps] = await pool.query(
      'SELECT * FROM finance_ratio_snapshots WHERE period = ? AND period_type = ?',
      [period, periodType === 'YTD' ? 'YTD' : 'MONTHLY'],
    );
    const [allHistory] = await pool.query(
      'SELECT ratio_code, period AS period_key, actual AS value FROM finance_ratio_snapshots WHERE period_type = "MONTHLY" ORDER BY period ASC',
    );

    const snapMap = new Map(snaps.map((s) => [s.ratio_code, s]));
    const historyMap = new Map();
    for (const h of allHistory) {
      if (!historyMap.has(h.ratio_code)) historyMap.set(h.ratio_code, []);
      historyMap.get(h.ratio_code).push({ period_key: h.period_key, value: Number(h.value || 0) });
    }

    const items = configs.map((c) => {
      const s = snapMap.get(c.ratio_code);
      const hasSnap = Boolean(s);
      const direction = c.polarity === 'Turun' ? 'DECREASE' : c.polarity === 'Rentang' ? 'RANGE' : 'INCREASE';
      const healthCode = mapHealthCode(s?.status, hasSnap);
      const actualVal = hasSnap
        ? (c.ratio_code === 'PROD_EMP' || c.ratio_code === 'PROD_HR' ? Number(s.actual) * 1_000_000 : Number(s.actual))
        : null;
      const targetVal = Number(s?.target ?? c.default_target ?? 0);

      return {
        metric_code: c.ratio_code,
        metric_name: c.ratio_name,
        category: mapCategoryCode(c.category),
        category_label: c.category,
        unit_code: mapUnitCode(c.unit, c.ratio_code),
        actual: actualVal,
        data_status: hasSnap ? 'READY' : 'PENDING',
        formula_text: c.formula_text || '-',
        benchmark: {
          target_available: targetVal > 0 || c.target_min !== null,
          direction,
          target_value: targetVal,
          target_min: c.target_min !== null ? Number(c.target_min) : null,
          target_max: c.target_max !== null ? Number(c.target_max) : null,
          threshold_complete: true,
          governance_approved: s?.approval_status === 'APPROVED',
          source: 'BSC_PROVIDER',
          source_label: `Bobot ${c.ratio_weight_pts} pt · BSC Express Provider`,
        },
        evaluation: {
          health_code: healthCode,
          achievement_pct: hasSnap ? Number(s.achievement_pct) : 0,
        },
        history: historyMap.get(c.ratio_code) || [],
      };
    });

    const categoriesMap = new Map();
    for (const item of items) {
      if (!categoriesMap.has(item.category)) {
        categoriesMap.set(item.category, {
          category: item.category,
          total: 0,
          ready: 0,
          benchmark_complete: 0,
          attention: 0,
          trust_status: 'FINAL',
        });
      }
      const cat = categoriesMap.get(item.category);
      cat.total++;
      if (item.data_status === 'READY') cat.ready++;
      if (item.benchmark.target_available) cat.benchmark_complete++;
      if (['ATTENTION', 'CRITICAL', 'WARNING'].includes(item.evaluation.health_code)) cat.attention++;
      if (item.data_status !== 'READY') cat.trust_status = 'PARTIAL';
    }

    const readyCount = items.filter((i) => i.data_status === 'READY').length;
    const goodCount = items.filter((i) => i.evaluation.health_code === 'GOOD').length;
    const warningCount = items.filter((i) => i.evaluation.health_code === 'WARNING').length;
    const attentionCount = items.filter((i) => ['ATTENTION', 'CRITICAL'].includes(i.evaluation.health_code)).length;
    const benchmarkComplete = items.filter((i) => i.benchmark.target_available).length;

    res.json({
      status: true,
      data: {
        period,
        period_type: periodType,
        catalog: { valid: items.length === 19, total: items.length },
        summary: {
          total: items.length,
          ready: readyCount,
          pending: items.length - readyCount,
          benchmark_complete: benchmarkComplete,
          target_available: benchmarkComplete,
          attention: attentionCount,
          warning: warningCount,
          good: goodCount,
          health_final: readyCount === items.length && items.every((i) => i.benchmark.governance_approved),
        },
        categories: Array.from(categoriesMap.values()),
        items,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/access', (req, res) => {
  res.json({
    status: true,
    data: {
      username: req.user?.username || 'unknown',
      is_admin: true,
      role_code: req.user?.role || 'ADMIN',
      permissions: {
        can_manage_all_departments: true,
        can_view_all_departments_targets: true,
        can_manage_performance_master: true,
        can_close_all_performance_periods: true,
        can_reopen_performance_period: true,
      },
    },
  });
});

router.get('/cycles', async (_req, res, next) => {
  try {
    const [years] = await pool.query('SELECT DISTINCT year FROM periods ORDER BY year DESC');
    const cycles = years.map((y) => ({
      id: y.year,
      name: `Siklus BSC ${y.year}`,
      year: y.year,
      status: 'OPEN',
    }));
    res.json({ status: true, data: cycles });
  } catch (err) {
    next(err);
  }
});

router.get('/targets', async (req, res, next) => {
  try {
    const period = req.query.period && /^\d{4}-\d{2}$/.test(req.query.period) ? req.query.period : '2026-10';
    const [rows] = await pool.query(
      `SELECT o.*, r.target, r.actual, r.achievement_pct, r.status, r.approval_status, r.evidence_url
       FROM hris_objectives o
       LEFT JOIN hris_objective_realizations r ON r.objective_id = o.id AND r.period = ?
       WHERE o.is_active = 1
       ORDER BY o.dept_code, o.kpi_code`,
      [period],
    );
    res.json({ status: true, data: rows });
  } catch (err) {
    next(err);
  }
});

router.put('/targets/:id/realization', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const period = req.body?.period && /^\d{4}-\d{2}$/.test(req.body.period) ? req.body.period : '2026-10';
    const [objs] = await pool.query('SELECT * FROM hris_objectives WHERE id = ? LIMIT 1', [id]);
    if (!objs.length) return res.status(404).json({ status: false, message: 'Objective tidak ditemukan.' });

    const obj = objs[0];
    const target = Number(req.body?.target ?? 0);
    const actual = Number(req.body?.actual ?? 0);
    const { achievement_pct, status } = calculateAchievement({ polarity: obj.polarity, target, actual });

    await pool.query(
      `INSERT INTO hris_objective_realizations (objective_id, period, target, actual, achievement_pct, status, approval_status, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, 'DRAFT', ?)
       ON DUPLICATE KEY UPDATE target = VALUES(target), actual = VALUES(actual), achievement_pct = VALUES(achievement_pct), status = VALUES(status), approval_status = 'DRAFT'`,
      [id, period, target, actual, achievement_pct, status, req.user?.username || 'hris'],
    );
    res.json({ status: true, data: { objective_id: id, period, target, actual, achievement_pct, status } });
  } catch (err) {
    next(err);
  }
});

router.get('/action-plans', async (req, res, next) => {
  try {
    const period = req.query.period && /^\d{4}-\d{2}$/.test(req.query.period) ? req.query.period : '2026-10';
    const [rows] = await pool.query(
      `SELECT ap.*, o.kpi_code, o.kpi_name FROM hris_action_plans ap
       LEFT JOIN hris_objectives o ON o.id = ap.objective_id
       WHERE ap.period = ? ORDER BY ap.id DESC`,
      [period],
    );
    res.json({ status: true, data: rows });
  } catch (err) {
    next(err);
  }
});

export default router;
