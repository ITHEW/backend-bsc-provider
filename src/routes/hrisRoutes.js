import { Router } from 'express';
import pool from '../db/pool.js';
import { requireJwtAuth } from '../middleware/jwtAuth.js';
import { calculateAchievement } from '../services/scoringService.js';
import { recalculateRatiosForPeriod } from '../services/odooSyncService.js';
import { syncHewMainTargets } from '../services/hewMainSyncService.js';
import {
  seedCoaMasterAndExcelRules,
  attachOdooCoaContextToObjectives,
} from '../services/bscSarmutService.js';
import {
  attachBscScope,
  requireFullBscAccess,
  recordAuditLog,
} from '../services/accessScopeService.js';
import {
  notifyBalanceScoreCardHbt,
  runScheduledOdooSync,
  getSchedulerStatus,
} from '../services/schedulerService.js';

function parseJsonColumn(val, fallback = null) {
  if (val === null || val === undefined || val === '') return fallback;
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function normalizeCoaCodesInput(val) {
  if (val === undefined) return undefined;
  if (val === null || val === '') return [];
  if (Array.isArray(val)) {
    return val.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.startsWith('[')) {
      const parsed = parseJsonColumn(trimmed, []);
      return Array.isArray(parsed) ? parsed.map((v) => String(v).trim()).filter(Boolean) : [];
    }
    return trimmed
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeScoringRulesInput(val) {
  if (val === undefined) return undefined;
  if (val === null || val === '') return null;
  if (Array.isArray(val)) return val.length ? val : null;
  if (typeof val === 'string') {
    const parsed = parseJsonColumn(val.trim(), null);
    return Array.isArray(parsed) && parsed.length ? parsed : null;
  }
  return null;
}

function buildBridgeNote(explicitNote, coaCodes) {
  if (explicitNote !== undefined && explicitNote !== null && String(explicitNote).trim() !== '') {
    return String(explicitNote).trim();
  }
  if (Array.isArray(coaCodes) && coaCodes.length > 0) {
    return `CoA ${coaCodes.slice(0, 4).join(', ')}`;
  }
  return null;
}

const router = Router();
router.use(requireJwtAuth);
router.use(attachBscScope);

function resolvePeriod(rawPeriod) {
  if (rawPeriod && /^\d{4}-\d{2}$/.test(rawPeriod)) return rawPeriod;
  return '2026-10';
}

router.get('/departments', async (_req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM departments WHERE is_active = 1 ORDER BY dept_code');
    res.json({ status: true, data: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/periods', async (_req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM periods ORDER BY period DESC');
    res.json({ status: true, data: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/periods', async (req, res, next) => {
  try {
    const period = String(req.body?.period || '').trim();
    if (!/^\d{4}-\d{2}$/.test(period)) {
      return res.status(422).json({ status: false, message: 'Format periode harus YYYY-MM.' });
    }
    const [y, m] = period.split('-').map(Number);
    await pool.query(
      `INSERT IGNORE INTO periods (period, year, month, status) VALUES (?, ?, ?, 'OPEN')`,
      [period, y, m],
    );
    const [rows] = await pool.query('SELECT * FROM periods WHERE period = ? LIMIT 1', [period]);
    res.status(201).json({ status: true, data: rows[0], message: `Periode ${period} tersedia.` });
  } catch (err) {
    next(err);
  }
});

router.post('/periods/:period/toggle-status', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.params.period);
    const [rows] = await pool.query('SELECT * FROM periods WHERE period = ? LIMIT 1', [period]);
    if (!rows.length) {
      return res.status(404).json({ status: false, message: `Periode ${period} tidak ditemukan.` });
    }
    const nextStatus = rows[0].status === 'OPEN' ? 'CLOSED' : 'OPEN';
    await pool.query(
      `UPDATE periods SET status = ?, closed_by = ?, closed_at = IF(? = 'CLOSED', NOW(), NULL) WHERE period = ?`,
      [nextStatus, nextStatus === 'CLOSED' ? req.user?.username : null, nextStatus, period],
    );
    const [updated] = await pool.query('SELECT * FROM periods WHERE period = ? LIMIT 1', [period]);
    res.json({ status: true, data: updated[0], message: `Status periode ${period} diubah menjadi ${nextStatus}.` });
  } catch (err) {
    next(err);
  }
});

router.get('/workforce-metrics', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.query.period);
    const [rows] = await pool.query('SELECT * FROM hris_workforce_metrics WHERE period = ? LIMIT 1', [period]);
    res.json({ status: true, data: rows[0] || { period, fte_count: 0, effective_work_hours: 0, payroll_expense_idr: 0 } });
  } catch (err) {
    next(err);
  }
});

router.put('/workforce-metrics', async (req, res, next) => {
  try {
    const period = resolvePeriod(req.body?.period);
    const fte = Number(req.body?.fte_count ?? 0);
    const hours = Number(req.body?.effective_work_hours ?? 0);
    const payroll = Number(req.body?.payroll_expense_idr ?? 0);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO hris_workforce_metrics (period, fte_count, effective_work_hours, payroll_expense_idr, updated_by)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           fte_count = VALUES(fte_count),
           effective_work_hours = VALUES(effective_work_hours),
           payroll_expense_idr = VALUES(payroll_expense_idr),
           updated_by = VALUES(updated_by)`,
        [period, fte, hours, payroll, req.user?.username || 'hris'],
      );
      await recalculateRatiosForPeriod(conn, period);
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const [updated] = await pool.query('SELECT * FROM hris_workforce_metrics WHERE period = ? LIMIT 1', [period]);
    res.json({ status: true, data: updated[0], message: `Metrik tenaga kerja periode ${period} disimpan dan rasio produktivitas diperbarui.` });
  } catch (err) {
    next(err);
  }
});

router.get('/objectives', async (req, res, next) => {
  try {
    const scope = req.bscScope || { canAccessAll: true };
    const deptCode = scope.canAccessAll
      ? (req.query.dept_code ? String(req.query.dept_code).toUpperCase() : '')
      : scope.deptCode;
    const perspective = req.query.perspective ? String(req.query.perspective).toUpperCase() : '';
    const bscCategory = req.query.bsc_category ? String(req.query.bsc_category).toUpperCase() : '';
    const scopeType = req.query.scope_type ? String(req.query.scope_type).toUpperCase() : '';
    const search = req.query.search ? String(req.query.search).toLowerCase() : '';

    const [rows] = await pool.query('SELECT * FROM hris_objectives WHERE is_active = 1 ORDER BY dept_code, kpi_code');
    const filtered = rows.filter((r) => {
      if (deptCode && deptCode !== 'ALL' && r.dept_code !== deptCode) return false;
      if (perspective && perspective !== 'ALL' && r.perspective !== perspective) return false;
      if (bscCategory && bscCategory !== 'ALL' && String(r.bsc_category || '').toUpperCase() !== bscCategory) return false;
      if (scopeType && scopeType !== 'ALL' && String(r.scope_type || '').toUpperCase() !== scopeType) return false;
      if (search && !`${r.kpi_code} ${r.kpi_name} ${r.dept_code} ${r.formula_text || ''} ${r.coa_bridge_note || ''}`.toLowerCase().includes(search)) return false;
      return true;
    });
    res.json({ status: true, data: filtered, scope });
  } catch (err) {
    next(err);
  }
});

router.post('/objectives', requireFullBscAccess, async (req, res, next) => {
  try {
    const b = req.body || {};
    const {
      dept_code,
      kpi_code,
      kpi_name,
      metric_name = null,
      perspective = 'INTERNAL_PROCESS',
      scope_type = 'DEPARTMENT',
      bsc_category = 'COA_OBJECTIVE',
      parent_target_id = null,
      section_name = null,
      frequency = 'Monthly',
      owner_name = null,
      owner_job_name = null,
      driver_ratio_category = 'Profitabilitas',
      coa_bridge_note = null,
      formula_text = null,
      key_initiative = null,
      record_note = null,
      default_target = 0,
      polarity = 'Naik',
      unit = '%',
      weight_pct = 0,
      elasticity = 0.5,
      is_locked = false,
    } = b;

    if (!dept_code || !kpi_code || !kpi_name) {
      return res.status(422).json({ status: false, message: 'dept_code, kpi_code, dan kpi_name wajib diisi.' });
    }

    const coaCodes = normalizeCoaCodesInput(b.coa_codes_json ?? b.coa_codes);
    const scoringRules = normalizeScoringRulesInput(b.scoring_rules_json ?? b.scoring_rules);
    const finalBridgeNote = buildBridgeNote(coa_bridge_note, coaCodes);

    const [result] = await pool.query(
      `INSERT INTO hris_objectives
         (dept_code, kpi_code, kpi_name, metric_name, perspective, scope_type, bsc_category,
          parent_target_id, section_name, frequency, owner_name, owner_job_name,
          driver_ratio_category, coa_bridge_note, coa_codes_json, formula_text, scoring_rules_json,
          key_initiative, record_note, default_target, polarity, unit, weight_pct, elasticity, is_locked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        String(dept_code).toUpperCase(),
        String(kpi_code).toUpperCase(),
        kpi_name,
        metric_name,
        String(perspective).toUpperCase(),
        String(scope_type).toUpperCase(),
        String(bsc_category).toUpperCase(),
        parent_target_id ? Number(parent_target_id) : null,
        section_name,
        frequency,
        owner_name,
        owner_job_name,
        driver_ratio_category,
        finalBridgeNote,
        coaCodes !== undefined ? JSON.stringify(coaCodes) : null,
        formula_text,
        scoringRules ? JSON.stringify(scoringRules) : null,
        key_initiative,
        record_note,
        Number(default_target || 0),
        polarity,
        unit,
        Number(weight_pct),
        Number(elasticity),
        is_locked ? 1 : 0,
      ],
    );

    const [created] = await pool.query('SELECT * FROM hris_objectives WHERE id = ?', [result.insertId]);
    await recordAuditLog({
      req,
      action: 'CREATE_OBJECTIVE',
      entityType: 'hris_objectives',
      entityId: created[0].id,
      summary: `Tambah KPI ${created[0].kpi_code} (${created[0].dept_code})`,
      after: created[0],
    });
    res.status(201).json({ status: true, data: created[0], message: 'Sasaran mutu baru berhasil ditambahkan.' });
  } catch (err) {
    next(err);
  }
});

router.put('/objectives/:id', requireFullBscAccess, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [existingRows] = await pool.query('SELECT * FROM hris_objectives WHERE id = ? LIMIT 1', [id]);
    if (!existingRows.length) {
      return res.status(404).json({ status: false, message: 'Sasaran mutu tidak ditemukan.' });
    }

    const existing = existingRows[0];
    const b = req.body || {};

    const hasCoaCodes = Object.prototype.hasOwnProperty.call(b, 'coa_codes_json') || Object.prototype.hasOwnProperty.call(b, 'coa_codes');
    const nextCoaCodes = hasCoaCodes
      ? normalizeCoaCodesInput(b.coa_codes_json ?? b.coa_codes)
      : parseJsonColumn(existing.coa_codes_json, []);

    const hasRules = Object.prototype.hasOwnProperty.call(b, 'scoring_rules_json') || Object.prototype.hasOwnProperty.call(b, 'scoring_rules');
    const nextRules = hasRules
      ? normalizeScoringRulesInput(b.scoring_rules_json ?? b.scoring_rules)
      : parseJsonColumn(existing.scoring_rules_json, null);

    const hasBridgeNote = Object.prototype.hasOwnProperty.call(b, 'coa_bridge_note');
    const nextBridgeNote = hasBridgeNote
      ? buildBridgeNote(b.coa_bridge_note, nextCoaCodes)
      : hasCoaCodes
        ? buildBridgeNote(null, nextCoaCodes)
        : existing.coa_bridge_note;

    await pool.query(
      `UPDATE hris_objectives
       SET dept_code = ?,
           kpi_code = ?,
           kpi_name = ?,
           metric_name = ?,
           perspective = ?,
           scope_type = ?,
           bsc_category = ?,
           parent_target_id = ?,
           section_name = ?,
           frequency = ?,
           owner_name = ?,
           owner_job_name = ?,
           driver_ratio_category = ?,
           coa_bridge_note = ?,
           coa_codes_json = ?,
           formula_text = ?,
           scoring_rules_json = ?,
           key_initiative = ?,
           record_note = ?,
           default_target = ?,
           polarity = ?,
           unit = ?,
           weight_pct = ?,
           elasticity = ?,
           is_locked = ?
       WHERE id = ?`,
      [
        b.dept_code ? String(b.dept_code).toUpperCase() : existing.dept_code,
        b.kpi_code ? String(b.kpi_code).toUpperCase() : existing.kpi_code,
        b.kpi_name ?? existing.kpi_name,
        b.metric_name !== undefined ? b.metric_name : existing.metric_name,
        b.perspective ? String(b.perspective).toUpperCase() : existing.perspective,
        b.scope_type ? String(b.scope_type).toUpperCase() : existing.scope_type,
        b.bsc_category ? String(b.bsc_category).toUpperCase() : existing.bsc_category,
        b.parent_target_id !== undefined ? (b.parent_target_id ? Number(b.parent_target_id) : null) : existing.parent_target_id,
        b.section_name !== undefined ? b.section_name : existing.section_name,
        b.frequency !== undefined ? b.frequency : existing.frequency,
        b.owner_name !== undefined ? b.owner_name : existing.owner_name,
        b.owner_job_name !== undefined ? b.owner_job_name : existing.owner_job_name,
        b.driver_ratio_category ?? existing.driver_ratio_category,
        nextBridgeNote,
        nextCoaCodes !== undefined ? JSON.stringify(nextCoaCodes) : null,
        b.formula_text !== undefined ? b.formula_text : existing.formula_text,
        nextRules ? JSON.stringify(nextRules) : null,
        b.key_initiative !== undefined ? b.key_initiative : existing.key_initiative,
        b.record_note !== undefined ? b.record_note : existing.record_note,
        b.default_target !== undefined ? Number(b.default_target || 0) : existing.default_target,
        b.polarity ?? existing.polarity,
        b.unit ?? existing.unit,
        b.weight_pct !== undefined ? Number(b.weight_pct) : existing.weight_pct,
        b.elasticity !== undefined ? Number(b.elasticity) : existing.elasticity,
        typeof b.is_locked === 'boolean' ? (b.is_locked ? 1 : 0) : existing.is_locked,
        id,
      ],
    );

    const [updated] = await pool.query('SELECT * FROM hris_objectives WHERE id = ?', [id]);
    await recordAuditLog({
      req,
      action: 'UPDATE_OBJECTIVE',
      entityType: 'hris_objectives',
      entityId: id,
      summary: `Perbarui KPI ${updated[0].kpi_code} (${updated[0].dept_code})`,
      before: existing,
      after: updated[0],
    });
    res.json({ status: true, data: updated[0], message: 'Master sasaran mutu diperbarui.' });
  } catch (err) {
    next(err);
  }
});

router.delete('/objectives/:id', requireFullBscAccess, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [existingRows] = await pool.query('SELECT * FROM hris_objectives WHERE id = ? LIMIT 1', [id]);
    await pool.query('UPDATE hris_objectives SET is_active = 0 WHERE id = ?', [id]);
    await recordAuditLog({
      req,
      action: 'DEACTIVATE_OBJECTIVE',
      entityType: 'hris_objectives',
      entityId: id,
      summary: `Nonaktifkan KPI ${existingRows[0]?.kpi_code || id}`,
      before: existingRows[0] || null,
    });
    res.json({ status: true, message: 'Sasaran mutu dinonaktifkan.' });
  } catch (err) {
    next(err);
  }
});

router.get('/realizations', async (req, res, next) => {
  try {
    const scope = req.bscScope || { canAccessAll: true };
    const period = resolvePeriod(req.query.period);
    const deptCode = scope.canAccessAll
      ? (req.query.dept_code ? String(req.query.dept_code).toUpperCase() : '')
      : scope.deptCode;
    const approvalStatus = req.query.approval_status ? String(req.query.approval_status).toUpperCase() : '';

    const [rows] = await pool.query(
      `SELECT o.*, r.id AS realization_id, ? AS period, r.target, r.actual, r.target_min, r.target_max,
              r.achievement_pct, r.status, r.data_source, r.evidence_url, r.notes,
              COALESCE(r.approval_status, 'DRAFT') AS approval_status, COALESCE(r.source_version, 1) AS source_version
       FROM hris_objectives o
       LEFT JOIN hris_objective_realizations r
         ON r.objective_id = o.id AND r.period = ?
       WHERE o.is_active = 1
       ORDER BY o.dept_code, o.kpi_code`,
      [period, period],
    );

    const filtered = rows.filter((r) => {
      if (deptCode && deptCode !== 'ALL' && r.dept_code !== deptCode) return false;
      if (approvalStatus && approvalStatus !== 'ALL' && r.approval_status !== approvalStatus) return false;
      return true;
    });

    res.json({ status: true, data: { period, items: filtered, scope } });
  } catch (err) {
    next(err);
  }
});

router.put('/realizations/:objectiveId', async (req, res, next) => {
  try {
    const scope = req.bscScope || { canAccessAll: true };
    const objectiveId = Number(req.params.objectiveId);
    const period = resolvePeriod(req.body?.period);

    const [periodRows] = await pool.query('SELECT status FROM periods WHERE period = ? LIMIT 1', [period]);
    if (periodRows[0]?.status === 'CLOSED') {
      return res.status(409).json({ status: false, message: `Periode ${period} telah CLOSED.` });
    }

    const [objRows] = await pool.query('SELECT * FROM hris_objectives WHERE id = ? AND is_active = 1 LIMIT 1', [objectiveId]);
    if (!objRows.length) {
      return res.status(404).json({ status: false, message: 'Objective tidak ditemukan.' });
    }

    const obj = objRows[0];
    if (!scope.canAccessAll && obj.dept_code !== scope.deptCode) {
      return res.status(403).json({
        status: false,
        code: 'FORBIDDEN',
        message: `Akses ditolak: KPI ${obj.kpi_code} milik departemen ${obj.dept_code}, bukan ${scope.deptCode}.`,
      });
    }

    const [beforeRealRows] = await pool.query(
      'SELECT * FROM hris_objective_realizations WHERE objective_id = ? AND period = ? LIMIT 1',
      [objectiveId, period],
    );
    const target = Number(req.body?.target ?? obj.default_target ?? 0);
    const actual = Number(req.body?.actual ?? 0);
    const targetMin = req.body?.target_min ?? null;
    const targetMax = req.body?.target_max ?? null;
    const scoringRules = parseJsonColumn(obj.scoring_rules_json, null);
    const { achievement_pct, status } = calculateAchievement({
      polarity: obj.polarity,
      target,
      actual,
      targetMin,
      targetMax,
      scoringRules,
    });

    await pool.query(
      `INSERT INTO hris_objective_realizations
         (objective_id, period, target, actual, target_min, target_max, achievement_pct, status, data_source, evidence_url, notes, approval_status, source_version, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', 1, ?)
       ON DUPLICATE KEY UPDATE
         target = VALUES(target),
         actual = VALUES(actual),
         target_min = VALUES(target_min),
         target_max = VALUES(target_max),
         achievement_pct = VALUES(achievement_pct),
         status = VALUES(status),
         data_source = VALUES(data_source),
         evidence_url = VALUES(evidence_url),
         notes = VALUES(notes),
         approval_status = 'DRAFT',
         source_version = source_version + 1,
         updated_by = VALUES(updated_by)`,
      [
        objectiveId,
        period,
        target,
        actual,
        targetMin,
        targetMax,
        achievement_pct,
        status,
        req.body?.data_source || 'HRIS',
        req.body?.evidence_url || null,
        req.body?.notes || null,
        req.user?.username || 'hris',
      ],
    );

    const [updated] = await pool.query(
      'SELECT * FROM hris_objective_realizations WHERE objective_id = ? AND period = ? LIMIT 1',
      [objectiveId, period],
    );
    await recordAuditLog({
      req,
      action: 'UPDATE_REALIZATION',
      entityType: 'hris_objective_realizations',
      entityId: objectiveId,
      period,
      summary: `Input realisasi ${obj.kpi_code} (${obj.dept_code}): Actual ${actual} / Target ${target} -> ${achievement_pct}%`,
      before: beforeRealRows[0] || null,
      after: updated[0],
    });
    res.json({ status: true, data: updated[0], message: `Realisasi ${obj.kpi_code} periode ${period} disimpan.` });
  } catch (err) {
    next(err);
  }
});

router.post('/realizations/submit', async (req, res, next) => {
  try {
    const scope = req.bscScope || { canAccessAll: true };
    const period = resolvePeriod(req.body?.period);
    const deptCode = scope.canAccessAll
      ? (req.body?.dept_code ? String(req.body.dept_code).toUpperCase() : null)
      : scope.deptCode;

    let sql = `UPDATE hris_objective_realizations r
               JOIN hris_objectives o ON o.id = r.objective_id
               SET r.approval_status = 'SUBMITTED'
               WHERE r.period = ? AND r.approval_status IN ('DRAFT', 'REJECTED')`;
    const params = [period];
    if (deptCode && deptCode !== 'ALL') {
      sql += ' AND o.dept_code = ?';
      params.push(deptCode);
    }
    const [result] = await pool.query(sql, params);
    await recordAuditLog({
      req,
      action: 'SUBMIT_REALIZATIONS',
      entityType: 'hris_objective_realizations',
      period,
      summary: `Submit approval ${result.affectedRows} KPI (${deptCode || 'ALL'})`,
    });
    res.json({ status: true, data: { updated: result.affectedRows }, message: 'Realisasi diajukan untuk persetujuan.' });
  } catch (err) {
    next(err);
  }
});

router.post('/realizations/approve', requireFullBscAccess, async (req, res, next) => {
  try {
    const period = resolvePeriod(req.body?.period);
    const deptCode = req.body?.dept_code ? String(req.body.dept_code).toUpperCase() : null;
    const objectiveIds = Array.isArray(req.body?.objective_ids)
      ? req.body.objective_ids.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : [];
    const decision = String(req.body?.decision || 'APPROVED').toUpperCase() === 'REJECTED' ? 'REJECTED' : 'APPROVED';
    const reviewNotes = req.body?.review_notes ? String(req.body.review_notes).trim() : null;

    let sql = `UPDATE hris_objective_realizations r
               JOIN hris_objectives o ON o.id = r.objective_id
               SET r.approval_status = ?,
                   r.approved_by = ?,
                   r.approved_at = IF(? = 'APPROVED', NOW(), NULL),
                   r.notes = CASE WHEN ? IS NOT NULL AND ? <> '' THEN CONCAT(COALESCE(r.notes, ''), IF(COALESCE(r.notes, '') = '', '', ' | '), '[Review] ', ?) ELSE r.notes END
               WHERE r.period = ?`;
    const params = [decision, req.user?.username || 'approver', decision, reviewNotes, reviewNotes, reviewNotes, period];
    if (deptCode && deptCode !== 'ALL') {
      sql += ' AND o.dept_code = ?';
      params.push(deptCode);
    }
    if (objectiveIds.length > 0) {
      sql += ` AND r.objective_id IN (${objectiveIds.map(() => '?').join(',')})`;
      params.push(...objectiveIds);
    }

    const [result] = await pool.query(sql, params);
    await recordAuditLog({
      req,
      action: decision === 'APPROVED' ? 'APPROVE_REALIZATIONS' : 'REJECT_REALIZATIONS',
      entityType: 'hris_objective_realizations',
      entityId: objectiveIds.length ? objectiveIds.join(',') : (deptCode || 'ALL'),
      period,
      summary: `${decision} ${result.affectedRows} KPI (${deptCode || 'selected'})`,
      after: { decision, reviewNotes, objectiveIds },
    });

    if (decision === 'APPROVED' && result.affectedRows > 0 && process.env.NODE_ENV !== 'test') {
      notifyBalanceScoreCardHbt({ period, reason: 'approval' }).catch(() => {});
    }

    res.json({
      status: true,
      data: { updated: result.affectedRows, decision },
      message: `Realisasi sasaran mutu periode ${period} diubah menjadi ${decision}.`,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/realizations/auto-compute-coa', async (req, res, next) => {
  try {
    const scope = req.bscScope || { canAccessAll: true };
    const period = resolvePeriod(req.body?.period || req.query?.period);
    const deptCode = scope.canAccessAll
      ? (req.body?.dept_code ? String(req.body.dept_code).toUpperCase() : null)
      : scope.deptCode;

    let sql = 'SELECT * FROM hris_objectives WHERE is_active = 1';
    const params = [];
    if (deptCode && deptCode !== 'ALL') {
      sql += ' AND dept_code = ?';
      params.push(deptCode);
    }
    const [objectives] = await pool.query(sql, params);
    const result = await attachOdooCoaContextToObjectives(period, objectives);
    await recordAuditLog({
      req,
      action: 'AUTO_COMPUTE_COA',
      entityType: 'hris_objective_realizations',
      period,
      summary: `Hitung CoA Odoo (${deptCode || 'ALL'}): ${result.auto_scored_count} KPI dihitung`,
      after: result,
    });
    res.json({
      status: true,
      data: result,
      message: `Saldo Odoo periode ${period} dimuat (${result.odoo_accounts_loaded} akun), ${result.auto_scored_count} sasaran mutu CoA dihitung otomatis.`,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/coa-master', async (req, res, next) => {
  try {
    const statementType = req.query.statement_type ? String(req.query.statement_type).toUpperCase() : '';
    const deptCode = req.query.dept_code ? String(req.query.dept_code).toUpperCase() : '';
    const search = req.query.search ? String(req.query.search).toLowerCase() : '';
    const includeInactive = String(req.query.include_inactive || '') === '1';

    const [rows] = await pool.query(
      `SELECT * FROM coa_master ${includeInactive ? '' : 'WHERE is_active = 1'} ORDER BY statement_type, coa_code`,
    );
    const filtered = rows.filter((row) => {
      if (statementType && statementType !== 'ALL' && row.statement_type !== statementType) return false;
      if (deptCode && deptCode !== 'ALL') {
        const owners = parseJsonColumn(row.owner_depts_json, []);
        if (!Array.isArray(owners) || !owners.map((d) => String(d).toUpperCase()).includes(deptCode)) return false;
      }
      if (search) {
        const hay = `${row.coa_code} ${row.coa_name} ${row.account_group} ${row.notes || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    res.json({ status: true, data: filtered });
  } catch (err) {
    next(err);
  }
});

router.post('/coa-master', requireFullBscAccess, async (req, res, next) => {
  try {
    const b = req.body || {};
    const coaCode = String(b.coa_code || '').trim();
    const coaName = String(b.coa_name || '').trim();
    if (!coaCode || !coaName) {
      return res.status(422).json({ status: false, message: 'coa_code dan coa_name wajib diisi.' });
    }
    const statementType = String(b.statement_type || 'PNL').toUpperCase() === 'BALANCE_SHEET' ? 'BALANCE_SHEET' : 'PNL';
    const accountGroup = String(b.account_group || 'Operasional').trim();
    const ownerDepts = normalizeCoaCodesInput(b.owner_depts_json ?? b.owner_depts ?? []);
    const notes = b.notes ? String(b.notes).trim() : null;
    const isActive = b.is_active === false ? 0 : 1;

    await pool.query(
      `INSERT INTO coa_master (coa_code, coa_name, statement_type, account_group, owner_depts_json, notes, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         coa_name = VALUES(coa_name),
         statement_type = VALUES(statement_type),
         account_group = VALUES(account_group),
         owner_depts_json = VALUES(owner_depts_json),
         notes = VALUES(notes),
         is_active = VALUES(is_active)`,
      [coaCode, coaName, statementType, accountGroup, JSON.stringify(ownerDepts || []), notes, isActive],
    );

    const [saved] = await pool.query('SELECT * FROM coa_master WHERE coa_code = ? LIMIT 1', [coaCode]);
    await recordAuditLog({
      req,
      action: 'UPSERT_COA',
      entityType: 'coa_master',
      entityId: saved[0].id,
      summary: `Simpan CoA ${coaCode} — ${coaName}`,
      after: saved[0],
    });
    res.status(201).json({ status: true, data: saved[0], message: `CoA ${coaCode} disimpan.` });
  } catch (err) {
    next(err);
  }
});

router.put('/coa-master/:id', requireFullBscAccess, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM coa_master WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) {
      return res.status(404).json({ status: false, message: 'CoA tidak ditemukan.' });
    }
    const existing = rows[0];
    const b = req.body || {};
    const hasOwners = Object.prototype.hasOwnProperty.call(b, 'owner_depts_json') || Object.prototype.hasOwnProperty.call(b, 'owner_depts');
    const nextOwners = hasOwners
      ? normalizeCoaCodesInput(b.owner_depts_json ?? b.owner_depts)
      : parseJsonColumn(existing.owner_depts_json, []);

    await pool.query(
      `UPDATE coa_master
       SET coa_code = ?,
           coa_name = ?,
           statement_type = ?,
           account_group = ?,
           owner_depts_json = ?,
           notes = ?,
           is_active = ?
       WHERE id = ?`,
      [
        b.coa_code ? String(b.coa_code).trim() : existing.coa_code,
        b.coa_name !== undefined ? String(b.coa_name).trim() : existing.coa_name,
        b.statement_type ? (String(b.statement_type).toUpperCase() === 'BALANCE_SHEET' ? 'BALANCE_SHEET' : 'PNL') : existing.statement_type,
        b.account_group !== undefined ? String(b.account_group).trim() : existing.account_group,
        JSON.stringify(nextOwners || []),
        b.notes !== undefined ? (b.notes ? String(b.notes).trim() : null) : existing.notes,
        typeof b.is_active === 'boolean' ? (b.is_active ? 1 : 0) : existing.is_active,
        id,
      ],
    );

    const [updated] = await pool.query('SELECT * FROM coa_master WHERE id = ? LIMIT 1', [id]);
    await recordAuditLog({
      req,
      action: 'UPDATE_COA',
      entityType: 'coa_master',
      entityId: id,
      summary: `Perbarui CoA ${updated[0].coa_code}`,
      before: existing,
      after: updated[0],
    });
    res.json({ status: true, data: updated[0], message: `CoA ${updated[0].coa_code} diperbarui.` });
  } catch (err) {
    next(err);
  }
});

router.post('/coa-master/seed-excel', requireFullBscAccess, async (req, res, next) => {
  try {
    const result = await seedCoaMasterAndExcelRules();
    await recordAuditLog({
      req,
      action: 'SEED_EXCEL_COA',
      entityType: 'coa_master',
      summary: `Seed Excel: ${result.coa_upserted} CoA, ${result.objectives_enriched} KPI`,
      after: result,
    });
    res.json({
      status: true,
      data: result,
      message: `Seed Excel selesai: ${result.coa_upserted} CoA Master & ${result.objectives_enriched} Sasaran Mutu diperkaya.`,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/action-plans', async (req, res, next) => {
  try {
    const scope = req.bscScope || { canAccessAll: true };
    const period = req.query.period ? resolvePeriod(req.query.period) : null;
    const deptCode = scope.canAccessAll
      ? (req.query.dept_code ? String(req.query.dept_code).toUpperCase() : null)
      : scope.deptCode;

    let sql = `SELECT ap.*, o.kpi_code, o.kpi_name, o.dept_code
               FROM hris_action_plans ap
               LEFT JOIN hris_objectives o ON o.id = ap.objective_id
               WHERE 1 = 1`;
    const params = [];
    if (period) {
      sql += ' AND ap.period = ?';
      params.push(period);
    }
    if (deptCode && deptCode !== 'ALL') {
      sql += ' AND ap.owner_dept = ?';
      params.push(deptCode);
    }
    sql += ' ORDER BY ap.id DESC';
    const [rows] = await pool.query(sql, params);
    res.json({ status: true, data: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/action-plans', async (req, res, next) => {
  try {
    const scope = req.bscScope || { canAccessAll: true };
    const { objective_id = null, period = '2026-10', title, owner_dept, progress_pct = 0, evidence_url = null, due_date = null } = req.body || {};
    const effectiveDept = scope.canAccessAll ? String(owner_dept || '').toUpperCase() : scope.deptCode;
    if (!title || !effectiveDept) {
      return res.status(422).json({ status: false, message: 'title dan owner_dept wajib diisi.' });
    }
    if (!scope.canAccessAll && objective_id) {
      const [objRows] = await pool.query('SELECT dept_code FROM hris_objectives WHERE id = ? LIMIT 1', [Number(objective_id)]);
      if (objRows.length && objRows[0].dept_code !== scope.deptCode) {
        return res.status(403).json({ status: false, code: 'FORBIDDEN', message: 'Akses ditolak untuk objective departemen lain.' });
      }
    }
    const prog = Math.max(0, Math.min(100, Number(progress_pct)));
    const status = prog >= 100 ? 'Completed' : prog > 0 ? 'On Progress' : 'Off-Target';
    const resolvedPeriod = resolvePeriod(period);

    const [result] = await pool.query(
      `INSERT INTO hris_action_plans (objective_id, period, title, owner_dept, progress_pct, status, evidence_url, due_date, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [objective_id, resolvedPeriod, title, effectiveDept, prog, status, evidence_url, due_date, req.user?.username || 'hris'],
    );
    const [created] = await pool.query('SELECT * FROM hris_action_plans WHERE id = ?', [result.insertId]);
    await recordAuditLog({
      req,
      action: 'CREATE_ACTION_PLAN',
      entityType: 'hris_action_plans',
      entityId: created[0].id,
      period: resolvedPeriod,
      summary: `Tambah Proker (${effectiveDept}): ${title}`,
      after: created[0],
    });
    res.status(201).json({ status: true, data: created[0], message: 'Program kerja ditambahkan.' });
  } catch (err) {
    next(err);
  }
});

router.put('/action-plans/:id', async (req, res, next) => {
  try {
    const scope = req.bscScope || { canAccessAll: true };
    const id = Number(req.params.id);
    const [existing] = await pool.query('SELECT * FROM hris_action_plans WHERE id = ? LIMIT 1', [id]);
    if (!existing.length) {
      return res.status(404).json({ status: false, message: 'Action plan tidak ditemukan.' });
    }
    if (!scope.canAccessAll && existing[0].owner_dept !== scope.deptCode) {
      return res.status(403).json({ status: false, code: 'FORBIDDEN', message: 'Akses ditolak untuk program kerja departemen lain.' });
    }
    const prog = req.body?.progress_pct !== undefined ? Math.max(0, Math.min(100, Number(req.body.progress_pct))) : existing[0].progress_pct;
    const status = req.body?.status || (prog >= 100 ? 'Completed' : prog > 0 ? 'On Progress' : 'Off-Target');
    const nextOwnerDept = scope.canAccessAll && req.body?.owner_dept ? String(req.body.owner_dept).toUpperCase() : null;

    await pool.query(
      `UPDATE hris_action_plans
       SET title = COALESCE(?, title),
           owner_dept = COALESCE(?, owner_dept),
           progress_pct = ?,
           status = ?,
           evidence_url = COALESCE(?, evidence_url),
           due_date = COALESCE(?, due_date)
       WHERE id = ?`,
      [req.body?.title ?? null, nextOwnerDept, prog, status, req.body?.evidence_url ?? null, req.body?.due_date ?? null, id],
    );
    const [updated] = await pool.query('SELECT * FROM hris_action_plans WHERE id = ?', [id]);
    await recordAuditLog({
      req,
      action: 'UPDATE_ACTION_PLAN',
      entityType: 'hris_action_plans',
      entityId: id,
      period: updated[0].period,
      summary: `Update Proker ${updated[0].title} (${prog}%)`,
      before: existing[0],
      after: updated[0],
    });
    res.json({ status: true, data: updated[0], message: 'Program kerja diperbarui.' });
  } catch (err) {
    next(err);
  }
});

router.delete('/action-plans/:id', async (req, res, next) => {
  try {
    const scope = req.bscScope || { canAccessAll: true };
    const id = Number(req.params.id);
    const [existing] = await pool.query('SELECT * FROM hris_action_plans WHERE id = ? LIMIT 1', [id]);
    if (!existing.length) {
      return res.status(404).json({ status: false, message: 'Action plan tidak ditemukan.' });
    }
    if (!scope.canAccessAll && existing[0].owner_dept !== scope.deptCode) {
      return res.status(403).json({ status: false, code: 'FORBIDDEN', message: 'Akses ditolak untuk program kerja departemen lain.' });
    }
    await pool.query('DELETE FROM hris_action_plans WHERE id = ?', [id]);
    await recordAuditLog({
      req,
      action: 'DELETE_ACTION_PLAN',
      entityType: 'hris_action_plans',
      entityId: id,
      period: existing[0].period,
      summary: `Hapus Proker ${existing[0].title}`,
      before: existing[0],
    });
    res.json({ status: true, message: 'Program kerja dihapus.' });
  } catch (err) {
    next(err);
  }
});

router.post('/sync-hew-main', requireFullBscAccess, async (req, res, next) => {
  try {
    const period = resolvePeriod(req.body?.period || req.query?.period);
    const cycleId = req.body?.cycle_id || req.query?.cycle_id || null;
    const result = await syncHewMainTargets({ period, cycleId });
    await recordAuditLog({
      req,
      action: 'SYNC_HEW_MAIN',
      entityType: 'hris_objectives',
      period,
      summary: `Sync HEW Main: ${result.objectives_synced} KPI`,
      after: result,
    });
    res.json({
      status: true,
      message: `Berhasil menarik ${result.objectives_synced} sasaran mutu dari ${result.departments_count} departemen.`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/audit-logs', requireFullBscAccess, async (req, res, next) => {
  try {
    const limit = Math.min(200, Math.max(10, Number(req.query.limit || 50)));
    const entityType = req.query.entity_type ? String(req.query.entity_type).trim() : '';
    const period = req.query.period ? String(req.query.period).trim() : '';
    let sql = 'SELECT * FROM audit_logs WHERE 1 = 1';
    const params = [];
    if (entityType) {
      sql += ' AND entity_type = ?';
      params.push(entityType);
    }
    if (period) {
      sql += ' AND period = ?';
      params.push(period);
    }
    sql += ' ORDER BY id DESC LIMIT ?';
    params.push(limit);
    const [rows] = await pool.query(sql, params);
    res.json({ status: true, data: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/scheduler/status', requireFullBscAccess, (_req, res) => {
  res.json({ status: true, data: getSchedulerStatus() });
});

router.post('/scheduler/run', requireFullBscAccess, async (req, res, next) => {
  try {
    const period = req.body?.period ? resolvePeriod(req.body.period) : null;
    const result = await runScheduledOdooSync({ period, notifyCockpit: true });
    res.json({ status: true, data: result, message: 'Sinkronisasi Odoo & notifikasi Cockpit selesai dijalankan.' });
  } catch (err) {
    next(err);
  }
});

export default router;
