import { Router } from 'express';
import pool from '../db/pool.js';
import { requireBscApiKey } from '../middleware/bscApiKeyAuth.js';
import { syncHewMainTargets } from '../services/hewMainSyncService.js';
import { applyDemoAchievementsForPeriod } from '../services/demoAchievementService.js';
import { syncOdooAndRecalculate } from '../services/odooSyncService.js';

const router = Router();
router.use(requireBscApiKey);

function resolvePeriod(rawPeriod) {
  if (rawPeriod && /^\d{4}-\d{2}$/.test(rawPeriod)) return rawPeriod;
  return '2026-10';
}

router.get('/health', async (_req, res, next) => {
  try {
    const [[finLog]] = await pool.query(
      "SELECT COUNT(*) AS cnt, MAX(updated_at) AS last_at FROM finance_ratio_snapshots WHERE approval_status = 'APPROVED'",
    );
    const [[hrisLog]] = await pool.query(
      `SELECT COUNT(*) AS cnt, MAX(r.updated_at) AS last_at
       FROM hris_objective_realizations r
       INNER JOIN hris_objectives o ON o.id = r.objective_id
       WHERE o.is_active = 1 AND r.approval_status = 'APPROVED'`,
    );
    res.json({
      status: true,
      service: 'hew-bsc-provider',
      finance_monitoring: {
        ready: Number(finLog.cnt) > 0,
        approved_ratios_count: Number(finLog.cnt),
        last_updated_at: finLog.last_at,
      },
      hris_objectives: {
        ready: Number(hrisLog.cnt) > 0,
        approved_realizations_count: Number(hrisLog.cnt),
        last_updated_at: hrisLog.last_at,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post('/sync-hew-main', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.body?.period || req.query?.period);
    const cycleId = req.body?.cycle_id || req.query?.cycle_id || null;
    const result = await syncHewMainTargets({ period, cycleId });
    res.json({
      status: true,
      message: `Sinkronisasi HEW Main API selesai (${result.objectives_synced} sasaran mutu, ${result.action_plans_synced} action plan).`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/seed-demo', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.body?.period || req.query?.period);
    const result = await applyDemoAchievementsForPeriod(period);
    res.json({
      status: true,
      message: `Data demo periode ${period} diterapkan (${result.demo_updated_count} KPI demo, ${result.live_preserved_count} KPI real dipertahankan).`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/sync-odoo-live', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.body?.period || req.query?.period);
    const result = await syncOdooAndRecalculate({
      period,
      approve: true,
      approvedBy: 'odoo-finance-monitor-live',
    });
    res.json({
      status: true,
      message: `Sinkronisasi live Odoo & Finance Monitoring periode ${period} berhasil (${result.ratiosUpdated} rasio diperbarui).`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/finance', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.query.period);
    const onlyApproved = String(req.query.only_approved ?? 'true') !== 'false';

    const [periodRows] = await pool.query('SELECT * FROM periods WHERE period = ? LIMIT 1', [period]);
    const [coaRows] = await pool.query('SELECT coa_code, coa_name, coa_group, amount_idr, source_ref, synced_at FROM finance_coa_snapshots WHERE period = ? ORDER BY coa_code', [period]);

    let ratioSql = `SELECT c.ratio_code, c.ratio_name, c.category, c.category_weight_pct, c.ratio_weight_pts,
                           c.polarity, c.unit, c.formula_text, c.linked_kpi_code,
                           s.target, s.actual, s.achievement_pct, s.status, s.numerator_val, s.denominator_val,
                           s.approval_status, s.approved_by, s.approved_at
                    FROM finance_ratio_configs c
                    INNER JOIN finance_ratio_snapshots s
                      ON s.ratio_code = c.ratio_code AND s.period = ? AND s.period_type = 'MONTHLY'
                    WHERE c.is_active = 1`;
    if (onlyApproved) {
      ratioSql += " AND s.approval_status = 'APPROVED'";
    }
    ratioSql += ' ORDER BY c.id';

    const [ratios] = await pool.query(ratioSql, [period]);

    res.json({
      status: true,
      data: {
        period,
        period_status: periodRows[0]?.status || 'OPEN',
        revenue: periodRows[0] || null,
        coa_snapshots: coaRows,
        ratios,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/hris-objectives', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.query.period);
    const onlyApproved = String(req.query.only_approved ?? 'true') !== 'false';

    const [departments] = await pool.query('SELECT dept_code, name, perspective_default, weight_pct FROM departments WHERE is_active = 1 ORDER BY id');
    const [workforceRows] = await pool.query('SELECT * FROM hris_workforce_metrics WHERE period = ? LIMIT 1', [period]);

    let objSql = `SELECT o.id AS source_objective_id, o.external_target_id, o.parent_target_id, o.dept_code, o.kpi_code, o.kpi_name,
                         o.metric_name, o.perspective, o.scope_type, o.bsc_category, o.section_name, o.frequency, o.owner_name, o.owner_job_name,
                         o.driver_ratio_category, o.coa_bridge_note, o.coa_codes_json, o.formula_text, o.scoring_rules_json,
                         o.key_initiative, o.record_note, o.polarity, o.unit, o.weight_pct, o.elasticity, o.is_locked,
                         r.period, r.target, r.actual, r.achievement_pct, r.status, r.data_source, r.evidence_url,
                         r.notes AS realization_notes, r.approval_status, r.source_version, r.approved_by, r.approved_at
                  FROM hris_objectives o
                  INNER JOIN hris_objective_realizations r
                    ON r.objective_id = o.id AND r.period = ?
                  WHERE o.is_active = 1`;
    if (onlyApproved) {
      objSql += " AND r.approval_status = 'APPROVED'";
    }
    objSql += ' ORDER BY o.dept_code, o.scope_type, o.kpi_code';

    const [objectives] = await pool.query(objSql, [period]);
    const [actionPlans] = await pool.query(
      `SELECT ap.*, o.kpi_code
       FROM hris_action_plans ap
       LEFT JOIN hris_objectives o ON o.id = ap.objective_id
       WHERE ap.period = ?
       ORDER BY ap.id`,
      [period],
    );

    res.json({
      status: true,
      data: {
        period,
        departments,
        workforce: workforceRows[0] || null,
        objectives,
        action_plans: actionPlans,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post('/ack', async (req, res, next) => {
  try {
    const { domain = 'SYSTEM', period = null, idempotency_key, status = 'SUCCESS', records_count = 0, message = '' } = req.body || {};
    if (!idempotency_key) {
      return res.status(422).json({ status: false, message: 'idempotency_key wajib dikirim.' });
    }

    await pool.query(
      `INSERT INTO sync_logs (direction, domain, period, idempotency_key, status, records_count, message)
       VALUES ('EXPORT_BSC', ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         status = VALUES(status),
         records_count = VALUES(records_count),
         message = VALUES(message)`,
      [domain, period, idempotency_key, status, Number(records_count), message],
    );

    res.json({ status: true, message: 'Acknowledgement dicatat.' });
  } catch (err) {
    next(err);
  }
});

export default router;
