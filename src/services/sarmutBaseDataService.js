import pool from '../db/pool.js';
import { recordAuditLog } from './accessScopeService.js';
import { loginHewMain } from './hewMainSyncService.js';
import {
  computeMoMDelta,
  currentPeriodString,
  extractPoLineEntries,
  isValidPeriod,
  listPeriodWindow,
  normalizeCategory,
  normalizeParamCode,
  normalizeSourceMode,
  normalizeSourceType,
  normalizeValueFormat,
  parseJsonSafe,
  parseKeywords,
  periodDateRange,
  previousPeriod,
  shiftPeriod,
  summarizePoMatches,
} from './sarmutBaseDataUtils.js';

const poLinesCache = new Map();
const PO_CACHE_TTL_MS = 90 * 1000;

function formatSqlDate(value, fallback = null) {
  if (!value) return fallback;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(value).trim();
  const isoMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return fallback;
}

function formatParameterRow(row) {
  return {
    id: Number(row.id),
    param_code: row.param_code,
    param_name: row.param_name,
    category: row.category,
    unit: row.unit,
    value_format: row.value_format,
    decimal_places: Number(row.decimal_places ?? 0),
    source_mode: row.source_mode,
    source_query: row.source_query || '',
    description: row.description || '',
    sort_order: Number(row.sort_order ?? 100),
    is_active: Number(row.is_active) === 1,
    created_by: row.created_by || null,
    updated_by: row.updated_by || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function listParameters({ includeInactive = false } = {}) {
  const where = includeInactive ? '' : 'WHERE is_active = 1';
  const [rows] = await pool.query(
    `SELECT * FROM sarmut_base_parameters ${where} ORDER BY sort_order ASC, id ASC`,
  );
  return rows.map(formatParameterRow);
}

export async function createParameter(payload = {}, req = null) {
  const paramName = String(payload.param_name || '').trim();
  if (!paramName) {
    const err = new Error('Nama parameter wajib diisi.');
    err.status = 400;
    throw err;
  }

  const paramCode = normalizeParamCode(payload.param_code || paramName);
  if (!paramCode) {
    const err = new Error('Kode parameter tidak valid.');
    err.status = 400;
    throw err;
  }

  const category = normalizeCategory(payload.category);
  const unit = String(payload.unit || 'Rp').trim().slice(0, 40) || 'Rp';
  const valueFormat = normalizeValueFormat(payload.value_format);
  const decimalPlaces = Math.max(0, Math.min(4, Number(payload.decimal_places ?? 0) || 0));
  const sourceMode = normalizeSourceMode(payload.source_mode);
  const sourceQuery = payload.source_query ? String(payload.source_query).trim().slice(0, 255) : null;
  const description = payload.description ? String(payload.description).trim().slice(0, 500) : null;
  const sortOrder = Number.isFinite(Number(payload.sort_order)) ? Number(payload.sort_order) : 100;
  const isActive = payload.is_active === false || Number(payload.is_active) === 0 ? 0 : 1;
  const actor = String(req?.user?.username || 'finance');

  try {
    const [result] = await pool.query(
      `INSERT INTO sarmut_base_parameters
         (param_code, param_name, category, unit, value_format, decimal_places, source_mode, source_query, description, sort_order, is_active, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        paramCode,
        paramName.slice(0, 200),
        category,
        unit,
        valueFormat,
        decimalPlaces,
        sourceMode,
        sourceQuery,
        description,
        sortOrder,
        isActive,
        actor,
        actor,
      ],
    );

    const [[created]] = await pool.query('SELECT * FROM sarmut_base_parameters WHERE id = ?', [
      result.insertId,
    ]);
    const formatted = formatParameterRow(created);

    await recordAuditLog({
      req,
      action: 'CREATE_PARAMETER',
      entityType: 'SARMUT_BASE_DATA',
      entityId: formatted.id,
      summary: `Tambah master parameter ${formatted.param_code} (${formatted.param_name})`,
      after: formatted,
    });

    return formatted;
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      const dupErr = new Error(`Kode parameter "${paramCode}" sudah digunakan.`);
      dupErr.status = 409;
      throw dupErr;
    }
    throw err;
  }
}

export async function updateParameter(id, payload = {}, req = null) {
  const numericId = Number(id);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    const err = new Error('ID parameter tidak valid.');
    err.status = 400;
    throw err;
  }

  const [[existingRow]] = await pool.query('SELECT * FROM sarmut_base_parameters WHERE id = ?', [
    numericId,
  ]);
  if (!existingRow) {
    const err = new Error('Parameter tidak ditemukan.');
    err.status = 404;
    throw err;
  }

  const before = formatParameterRow(existingRow);
  const paramName =
    payload.param_name !== undefined
      ? String(payload.param_name).trim().slice(0, 200)
      : before.param_name;
  if (!paramName) {
    const err = new Error('Nama parameter tidak boleh kosong.');
    err.status = 400;
    throw err;
  }

  const paramCode =
    payload.param_code !== undefined
      ? normalizeParamCode(payload.param_code) || before.param_code
      : before.param_code;
  const category =
    payload.category !== undefined ? normalizeCategory(payload.category) : before.category;
  const unit =
    payload.unit !== undefined
      ? String(payload.unit || '').trim().slice(0, 40) || before.unit
      : before.unit;
  const valueFormat =
    payload.value_format !== undefined
      ? normalizeValueFormat(payload.value_format)
      : before.value_format;
  const decimalPlaces =
    payload.decimal_places !== undefined
      ? Math.max(0, Math.min(4, Number(payload.decimal_places) || 0))
      : before.decimal_places;
  const sourceMode =
    payload.source_mode !== undefined
      ? normalizeSourceMode(payload.source_mode)
      : before.source_mode;
  const sourceQuery =
    payload.source_query !== undefined
      ? String(payload.source_query || '').trim().slice(0, 255) || null
      : before.source_query || null;
  const description =
    payload.description !== undefined
      ? String(payload.description || '').trim().slice(0, 500) || null
      : before.description || null;
  const sortOrder =
    payload.sort_order !== undefined && Number.isFinite(Number(payload.sort_order))
      ? Number(payload.sort_order)
      : before.sort_order;
  const isActive =
    payload.is_active !== undefined
      ? payload.is_active === true || Number(payload.is_active) === 1
        ? 1
        : 0
      : before.is_active
        ? 1
        : 0;
  const actor = String(req?.user?.username || 'finance');

  const PROTECTED_SYSTEM_PARAM_CODES = new Set([
    'CHEM_NITRIC',
    'CHEM_CITRIC',
    'CHEM_SOIL',
    'UTIL_GAS',
    'FIN_PREV_REVENUE',
  ]);
  if (PROTECTED_SYSTEM_PARAM_CODES.has(before.param_code) && paramCode !== before.param_code) {
    const err = new Error(`Kode parameter sistem "${before.param_code}" tidak dapat diubah.`);
    err.status = 400;
    throw err;
  }

  try {
    await pool.query(
      `UPDATE sarmut_base_parameters
       SET param_code = ?, param_name = ?, category = ?, unit = ?, value_format = ?,
           decimal_places = ?, source_mode = ?, source_query = ?, description = ?,
           sort_order = ?, is_active = ?, updated_by = ?
       WHERE id = ?`,
      [
        paramCode,
        paramName,
        category,
        unit,
        valueFormat,
        decimalPlaces,
        sourceMode,
        sourceQuery,
        description,
        sortOrder,
        isActive,
        actor,
        numericId,
      ],
    );
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      const dupErr = new Error(`Kode parameter "${paramCode}" sudah digunakan.`);
      dupErr.status = 409;
      throw dupErr;
    }
    throw err;
  }

  const [[updatedRow]] = await pool.query('SELECT * FROM sarmut_base_parameters WHERE id = ?', [
    numericId,
  ]);
  const after = formatParameterRow(updatedRow);

  await recordAuditLog({
    req,
    action: 'UPDATE_PARAMETER',
    entityType: 'SARMUT_BASE_DATA',
    entityId: numericId,
    summary: `Perbarui master parameter ${after.param_code} (${after.param_name})`,
    before,
    after,
  });

  return after;
}

export async function getPublishedData({
  period = '',
  category = 'ALL',
  search = '',
  historyMonths = 6,
} = {}) {
  const [publishedPeriodRows] = await pool.query(
    `SELECT period,
            COUNT(*) AS published_count,
            MAX(published_at) AS last_published_at,
            MAX(revision_no) AS max_revision_no
     FROM sarmut_base_values
     WHERE status = 'PUBLISHED' AND value_num IS NOT NULL
     GROUP BY period
     ORDER BY period DESC`,
  );

  const availablePeriods = publishedPeriodRows.map((r) => ({
    period: r.period,
    published_count: Number(r.published_count || 0),
    last_published_at: r.last_published_at,
    max_revision_no: Number(r.max_revision_no || 1),
  }));

  const requestedPeriod = isValidPeriod(period) ? String(period).trim() : '';
  const selectedPeriod =
    requestedPeriod || availablePeriods[0]?.period || currentPeriodString();
  const prevPer = previousPeriod(selectedPeriod);

  const [paramRows] = await pool.query(
    `SELECT * FROM sarmut_base_parameters WHERE is_active = 1 ORDER BY sort_order ASC, id ASC`,
  );
  const parameters = paramRows.map(formatParameterRow);

  const windowPeriods = listPeriodWindow(selectedPeriod, Math.max(2, Math.min(12, Number(historyMonths) || 6)));
  const queryPeriods = Array.from(new Set([...windowPeriods, selectedPeriod, prevPer].filter(Boolean)));

  let valueRows = [];
  if (queryPeriods.length > 0) {
    const [rows] = await pool.query(
      `SELECT v.*
       FROM sarmut_base_values v
       WHERE v.status = 'PUBLISHED'
         AND v.value_num IS NOT NULL
         AND v.period IN (?)`,
      [queryPeriods],
    );
    valueRows = rows;
  }

  const valueMap = new Map();
  for (const r of valueRows) {
    valueMap.set(`${r.period}:${r.parameter_id}`, r);
  }

  let latestPublishedAt = null;
  let latestPublishedBy = null;
  let maxRevisionNo = 0;

  const allPublishedItems = [];
  for (const param of parameters) {
    const cur = valueMap.get(`${selectedPeriod}:${param.id}`);
    if (!cur) continue;

    const prev = prevPer ? valueMap.get(`${prevPer}:${param.id}`) : null;
    const curVal = Number(cur.value_num);
    const prevVal = prev && prev.value_num !== null ? Number(prev.value_num) : null;
    const mom = computeMoMDelta(curVal, prevVal);

    if (cur.published_at && (!latestPublishedAt || new Date(cur.published_at) > new Date(latestPublishedAt))) {
      latestPublishedAt = cur.published_at;
      latestPublishedBy = cur.published_by || cur.updated_by || 'Finance';
    }
    if (Number(cur.revision_no || 1) > maxRevisionNo) {
      maxRevisionNo = Number(cur.revision_no || 1);
    }

    const sparkline = windowPeriods.map((p) => {
      const hit = valueMap.get(`${p}:${param.id}`);
      return {
        period: p,
        value: hit && hit.value_num !== null ? Number(hit.value_num) : null,
      };
    });

    allPublishedItems.push({
      parameter_id: param.id,
      param_code: param.param_code,
      param_name: param.param_name,
      category: param.category,
      unit: param.unit,
      value_format: param.value_format,
      decimal_places: param.decimal_places,
      source_mode: param.source_mode,
      description: param.description,
      sort_order: param.sort_order,
      period: selectedPeriod,
      value_num: curVal,
      prev_period: prevPer,
      prev_value_num: prevVal,
      mom_delta: mom.delta,
      mom_pct: mom.pct,
      mom_direction: mom.direction,
      source_type: cur.source_type,
      source_detail: parseJsonSafe(cur.source_detail_json, null),
      effective_date: formatSqlDate(cur.effective_date, null),
      notes: cur.notes || '',
      revision_no: Number(cur.revision_no || 1),
      revision_reason: cur.revision_reason || '',
      published_by: cur.published_by || null,
      published_at: cur.published_at || null,
      sparkline,
    });
  }

  const normalizedCat = String(category || 'ALL').trim().toUpperCase();
  const normalizedSearch = String(search || '').trim().toLowerCase();
  const filteredItems = allPublishedItems.filter((item) => {
    if (normalizedCat && normalizedCat !== 'ALL' && item.category !== normalizedCat) {
      return false;
    }
    if (normalizedSearch) {
      const hay = `${item.param_code} ${item.param_name} ${item.category} ${item.unit} ${item.notes} ${item.description}`.toLowerCase();
      if (!hay.includes(normalizedSearch)) return false;
    }
    return true;
  });

  const historyMatrix = parameters
    .map((param) => {
      const valuesByPeriod = {};
      let hasAny = false;
      for (const p of windowPeriods) {
        const hit = valueMap.get(`${p}:${param.id}`);
        if (hit && hit.value_num !== null) {
          valuesByPeriod[p] = Number(hit.value_num);
          hasAny = true;
        } else {
          valuesByPeriod[p] = null;
        }
      }
      return {
        parameter_id: param.id,
        param_code: param.param_code,
        param_name: param.param_name,
        category: param.category,
        unit: param.unit,
        value_format: param.value_format,
        decimal_places: param.decimal_places,
        has_any: hasAny,
        values: valuesByPeriod,
      };
    })
    .filter((row) => row.has_any);

  return {
    period: selectedPeriod,
    prev_period: prevPer,
    latest_published_period: availablePeriods[0]?.period || null,
    available_periods: availablePeriods,
    publication_meta: {
      is_published: allPublishedItems.length > 0,
      published_count: allPublishedItems.length,
      total_active_parameters: parameters.length,
      published_by: latestPublishedBy,
      published_at: latestPublishedAt,
      revision_no: maxRevisionNo || null,
    },
    categories: Array.from(new Set(allPublishedItems.map((i) => i.category))),
    items: filteredItems,
    all_items_count: allPublishedItems.length,
    history: {
      periods: windowPeriods,
      rows: historyMatrix,
    },
  };
}

export async function getManageData({ period = '' } = {}) {
  const selectedPeriod = isValidPeriod(period) ? String(period).trim() : currentPeriodString();
  const prevPer = previousPeriod(selectedPeriod);

  const parameters = await listParameters({ includeInactive: true });
  const activeParameters = parameters.filter((p) => p.is_active);

  const [valueRows] = await pool.query(
    `SELECT * FROM sarmut_base_values WHERE period IN (?, ?)`,
    [selectedPeriod, prevPer],
  );

  const curMap = new Map();
  const prevMap = new Map();
  for (const row of valueRows) {
    if (row.period === selectedPeriod) curMap.set(Number(row.parameter_id), row);
    if (row.period === prevPer) prevMap.set(Number(row.parameter_id), row);
  }

  let draftCount = 0;
  let publishedCount = 0;
  let emptyCount = 0;
  let lastPublishedAt = null;
  let lastPublishedBy = null;
  let maxRevisionNo = 0;

  const entries = activeParameters.map((param) => {
    const cur = curMap.get(param.id) || null;
    const prev = prevMap.get(param.id) || null;
    const curVal = cur && cur.value_num !== null ? Number(cur.value_num) : null;
    const prevVal = prev && prev.value_num !== null ? Number(prev.value_num) : null;
    const mom = computeMoMDelta(curVal, prevVal);
    const status = curVal === null ? 'EMPTY' : cur?.status || 'DRAFT';

    if (status === 'PUBLISHED') {
      publishedCount += 1;
      if (cur.published_at && (!lastPublishedAt || new Date(cur.published_at) > new Date(lastPublishedAt))) {
        lastPublishedAt = cur.published_at;
        lastPublishedBy = cur.published_by || cur.updated_by || null;
      }
      if (Number(cur.revision_no || 1) > maxRevisionNo) {
        maxRevisionNo = Number(cur.revision_no || 1);
      }
    } else if (status === 'DRAFT') {
      draftCount += 1;
    } else {
      emptyCount += 1;
    }

    return {
      ...param,
      parameter_id: param.id,
      period: selectedPeriod,
      value_id: cur ? Number(cur.id) : null,
      value_num: curVal,
      prev_period: prevPer,
      prev_value_num: prevVal,
      prev_status: prev?.status || null,
      mom_delta: mom.delta,
      mom_pct: mom.pct,
      mom_direction: mom.direction,
      source_type: cur?.source_type || 'MANUAL',
      source_detail: parseJsonSafe(cur?.source_detail_json, null),
      effective_date: formatSqlDate(cur?.effective_date, `${selectedPeriod}-01`),
      notes: cur?.notes || '',
      status,
      revision_no: Number(cur?.revision_no || 1),
      revision_reason: cur?.revision_reason || '',
      published_by: cur?.published_by || null,
      published_at: cur?.published_at || null,
      updated_by: cur?.updated_by || null,
      updated_at: cur?.updated_at || null,
    };
  });

  const [auditRows] = await pool.query(
    `SELECT id, actor_username, actor_dept, action, entity_id, period, summary, created_at
     FROM audit_logs
     WHERE entity_type = 'SARMUT_BASE_DATA'
       AND (period = ? OR period IS NULL)
     ORDER BY id DESC
     LIMIT 25`,
    [selectedPeriod],
  );

  return {
    period: selectedPeriod,
    prev_period: prevPer,
    summary: {
      total_active: activeParameters.length,
      filled_count: draftCount + publishedCount,
      draft_count: draftCount,
      published_count: publishedCount,
      empty_count: emptyCount,
      is_period_published: publishedCount > 0,
      all_published: activeParameters.length > 0 && publishedCount === activeParameters.length,
      last_published_at: lastPublishedAt,
      last_published_by: lastPublishedBy,
      max_revision_no: maxRevisionNo || null,
    },
    entries,
    parameters,
    audit_logs: auditRows,
  };
}

export async function savePeriodDrafts({ period, items = [], revisionReason = '' } = {}, req = null) {
  if (!isValidPeriod(period)) {
    const err = new Error('Format periode tidak valid. Gunakan YYYY-MM.');
    err.status = 400;
    throw err;
  }
  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('Daftar nilai parameter tidak boleh kosong.');
    err.status = 400;
    throw err;
  }

  const actor = String(req?.user?.username || 'finance');
  const trimmedReason = String(revisionReason || '').trim().slice(0, 500);

  const [existingRows] = await pool.query(
    `SELECT * FROM sarmut_base_values WHERE period = ?`,
    [period],
  );
  const existingMap = new Map(existingRows.map((r) => [Number(r.parameter_id), r]));

  // Check if any already-published item is being cleared or modified without revision reason
  let touchesPublished = false;
  for (const item of items) {
    const paramId = Number(item.parameter_id);
    const existing = existingMap.get(paramId);
    if (existing && existing.status === 'PUBLISHED') {
      const nextVal = item.value_num === '' || item.value_num === null || item.value_num === undefined
        ? null
        : Number(item.value_num);
      if (nextVal === null || !Number.isFinite(nextVal)) {
        const err = new Error(
          'Nilai parameter yang sudah dipublikasikan tidak dapat dikosongkan langsung. Gunakan tombol "Tarik Publikasi" terlebih dahulu.',
        );
        err.status = 400;
        throw err;
      }
      const prevVal = existing.value_num !== null ? Number(existing.value_num) : null;
      const nextNotes = String(item.notes ?? '').trim();
      const prevNotes = String(existing.notes ?? '').trim();
      if (nextVal !== prevVal || nextNotes !== prevNotes) {
        touchesPublished = true;
        break;
      }
    }
  }

  if (touchesPublished && !trimmedReason) {
    const err = new Error('Alasan revisi wajib diisi saat mengubah data yang sudah dipublikasikan.');
    err.status = 400;
    throw err;
  }

  const changedSummary = [];
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    for (const item of items) {
      const paramId = Number(item.parameter_id);
      if (!Number.isInteger(paramId) || paramId <= 0) continue;

      const hasVal =
        item.value_num !== '' &&
        item.value_num !== null &&
        item.value_num !== undefined &&
        Number.isFinite(Number(item.value_num));

      const existing = existingMap.get(paramId);
      if (!hasVal) {
        // Only clear if it's currently a DRAFT; never silently wipe PUBLISHED without explicit unpublish
        if (existing && existing.status === 'DRAFT') {
          await conn.query(`DELETE FROM sarmut_base_values WHERE id = ?`, [existing.id]);
        }
        continue;
      }

      const valueNum = Number(item.value_num);
      const sourceType = normalizeSourceType(item.source_type || existing?.source_type || 'MANUAL');
      const sourceDetailJson =
        item.source_detail !== undefined
          ? item.source_detail
            ? JSON.stringify(item.source_detail)
            : null
          : existing?.source_detail_json
            ? typeof existing.source_detail_json === 'string'
              ? existing.source_detail_json
              : JSON.stringify(existing.source_detail_json)
            : null;
      const effectiveDate = formatSqlDate(
        item.effective_date || existing?.effective_date,
        `${period}-01`,
      );
      const notes = String(item.notes ?? '').trim().slice(0, 500) || null;

      if (existing && existing.status === 'PUBLISHED') {
        const prevVal = existing.value_num !== null ? Number(existing.value_num) : null;
        const prevNotes = String(existing.notes ?? '').trim();
        const changed = prevVal !== valueNum || prevNotes !== String(notes || '');
        if (!changed) continue;

        const nextRev = Number(existing.revision_no || 1) + 1;
        await conn.query(
          `UPDATE sarmut_base_values
           SET value_num = ?, source_type = ?, source_detail_json = ?, effective_date = ?,
               notes = ?, revision_no = ?, revision_reason = ?, published_by = ?, published_at = NOW(), updated_by = ?
           WHERE id = ?`,
          [
            valueNum,
            sourceType,
            sourceDetailJson,
            effectiveDate,
            notes,
            nextRev,
            trimmedReason,
            actor,
            actor,
            existing.id,
          ],
        );
        changedSummary.push({ parameter_id: paramId, before: prevVal, after: valueNum, status: 'PUBLISHED', revision_no: nextRev });
      } else {
        await conn.query(
          `INSERT INTO sarmut_base_values
             (period, parameter_id, value_num, source_type, source_detail_json, effective_date, notes, status, revision_no, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'DRAFT', 1, ?)
           ON DUPLICATE KEY UPDATE
             value_num = VALUES(value_num),
             source_type = VALUES(source_type),
             source_detail_json = VALUES(source_detail_json),
             effective_date = VALUES(effective_date),
             notes = VALUES(notes),
             updated_by = VALUES(updated_by)`,
          [period, paramId, valueNum, sourceType, sourceDetailJson, effectiveDate, notes, actor],
        );
        changedSummary.push({
          parameter_id: paramId,
          before: existing?.value_num !== undefined && existing?.value_num !== null ? Number(existing.value_num) : null,
          after: valueNum,
          status: 'DRAFT',
        });
      }
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  if (changedSummary.length > 0) {
    await recordAuditLog({
      req,
      action: touchesPublished ? 'REVISE_PUBLISHED_VALUES' : 'SAVE_DRAFT_VALUES',
      entityType: 'SARMUT_BASE_DATA',
      period,
      summary: touchesPublished
        ? `Revisi ${changedSummary.length} parameter terpublikasi periode ${period}: ${trimmedReason}`
        : `Simpan draft ${changedSummary.length} parameter periode ${period}`,
      after: { changed_count: changedSummary.length, revision_reason: trimmedReason || null, changes: changedSummary },
    });
  }

  return getManageData({ period });
}

export async function copyFromPreviousMonth({ period, overwriteDrafts = false } = {}, req = null) {
  if (!isValidPeriod(period)) {
    const err = new Error('Format periode tidak valid. Gunakan YYYY-MM.');
    err.status = 400;
    throw err;
  }

  const prevPer = previousPeriod(period);
  const actor = String(req?.user?.username || 'finance');

  const [prevRows] = await pool.query(
    `SELECT v.*, p.param_code, p.param_name
     FROM sarmut_base_values v
     INNER JOIN sarmut_base_parameters p ON p.id = v.parameter_id AND p.is_active = 1
     WHERE v.period = ? AND v.value_num IS NOT NULL`,
    [prevPer],
  );

  if (prevRows.length === 0) {
    const err = new Error(`Belum ada data tersimpan pada bulan sebelumnya (${prevPer}) untuk disalin.`);
    err.status = 404;
    throw err;
  }

  const [curRows] = await pool.query(
    `SELECT * FROM sarmut_base_values WHERE period = ?`,
    [period],
  );
  const curMap = new Map(curRows.map((r) => [Number(r.parameter_id), r]));

  let copiedCount = 0;
  let skippedCount = 0;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const prev of prevRows) {
      const existing = curMap.get(Number(prev.parameter_id));
      if (existing && existing.status === 'PUBLISHED') {
        skippedCount += 1;
        continue;
      }
      if (existing && existing.value_num !== null && !overwriteDrafts) {
        skippedCount += 1;
        continue;
      }

      const detail = JSON.stringify({
        copied_from_period: prevPer,
        copied_from_status: prev.status,
      });

      await conn.query(
        `INSERT INTO sarmut_base_values
           (period, parameter_id, value_num, source_type, source_detail_json, effective_date, notes, status, revision_no, updated_by)
         VALUES (?, ?, ?, 'COPIED_PREV_MONTH', ?, ?, ?, 'DRAFT', 1, ?)
         ON DUPLICATE KEY UPDATE
           value_num = VALUES(value_num),
           source_type = VALUES(source_type),
           source_detail_json = VALUES(source_detail_json),
           notes = VALUES(notes),
           updated_by = VALUES(updated_by)`,
        [
          period,
          prev.parameter_id,
          prev.value_num,
          detail,
          `${period}-01`,
          prev.notes || `Disalin dari periode ${prevPer}`,
          actor,
        ],
      );
      copiedCount += 1;
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  await recordAuditLog({
    req,
    action: 'COPY_PREVIOUS_MONTH',
    entityType: 'SARMUT_BASE_DATA',
    period,
    summary: `Salin ${copiedCount} nilai dari ${prevPer} ke ${period} (dilewati: ${skippedCount})`,
    after: { from_period: prevPer, copied_count: copiedCount, skipped_count: skippedCount },
  });

  const data = await getManageData({ period });
  return { ...data, copy_result: { from_period: prevPer, copied_count: copiedCount, skipped_count: skippedCount } };
}

export async function publishPeriod(
  { period, parameterIds = null, items = null, revisionReason = '' } = {},
  req = null,
) {
  if (!isValidPeriod(period)) {
    const err = new Error('Format periode tidak valid. Gunakan YYYY-MM.');
    err.status = 400;
    throw err;
  }

  const actor = String(req?.user?.username || 'finance');
  const trimmedReason = String(revisionReason || '').trim().slice(0, 500) || null;
  const pendingItems = Array.isArray(items) ? items : [];

  const conn = await pool.getConnection();
  let revisedIds = [];
  let draftIds = [];
  let republishedIds = [];
  let candidates = [];

  try {
    await conn.beginTransaction();

    // Jika payload menyertakan perubahan dirty (items), simpan & publikasikan dalam 1 transaksi atomik
    // agar revision_no hanya bertambah +1 tepat untuk parameter yang benar-benar berubah.
    if (pendingItems.length > 0) {
      const [existingRows] = await conn.query(
        `SELECT * FROM sarmut_base_values WHERE period = ?`,
        [period],
      );
      const existingMap = new Map(existingRows.map((r) => [Number(r.parameter_id), r]));

      let touchesPublished = false;
      for (const item of pendingItems) {
        const paramId = Number(item.parameter_id);
        const existing = existingMap.get(paramId);
        if (existing && existing.status === 'PUBLISHED') {
          const nextVal =
            item.value_num === '' || item.value_num === null || item.value_num === undefined
              ? null
              : Number(item.value_num);
          if (nextVal === null || !Number.isFinite(nextVal)) {
            const err = new Error(
              'Nilai parameter yang sudah dipublikasikan tidak dapat dikosongkan langsung. Gunakan tombol "Tarik Publikasi" terlebih dahulu.',
            );
            err.status = 400;
            throw err;
          }
          const prevVal = existing.value_num !== null ? Number(existing.value_num) : null;
          const nextNotes = String(item.notes ?? '').trim();
          const prevNotes = String(existing.notes ?? '').trim();
          if (nextVal !== prevVal || nextNotes !== prevNotes) {
            touchesPublished = true;
          }
        }
      }
      if (touchesPublished && !trimmedReason) {
        const err = new Error('Alasan revisi wajib diisi saat mengubah data yang sudah dipublikasikan.');
        err.status = 400;
        throw err;
      }

      for (const item of pendingItems) {
        const paramId = Number(item.parameter_id);
        if (!Number.isInteger(paramId) || paramId <= 0) continue;

        const hasVal =
          item.value_num !== '' &&
          item.value_num !== null &&
          item.value_num !== undefined &&
          Number.isFinite(Number(item.value_num));

        const existing = existingMap.get(paramId);
        if (!hasVal) {
          if (existing && existing.status === 'DRAFT') {
            await conn.query(`DELETE FROM sarmut_base_values WHERE id = ?`, [existing.id]);
          }
          continue;
        }

        const valueNum = Number(item.value_num);
        const sourceType = normalizeSourceType(item.source_type || existing?.source_type || 'MANUAL');
        const sourceDetailJson =
          item.source_detail !== undefined
            ? item.source_detail
              ? JSON.stringify(item.source_detail)
              : null
            : existing?.source_detail_json
              ? typeof existing.source_detail_json === 'string'
                ? existing.source_detail_json
                : JSON.stringify(existing.source_detail_json)
              : null;
        const effectiveDate = formatSqlDate(
          item.effective_date || existing?.effective_date,
          `${period}-01`,
        );
        const notes = String(item.notes ?? '').trim().slice(0, 500) || null;

        if (existing && existing.status === 'PUBLISHED') {
          const prevVal = existing.value_num !== null ? Number(existing.value_num) : null;
          const prevNotes = String(existing.notes ?? '').trim();
          if (prevVal !== valueNum || prevNotes !== String(notes || '')) {
            await conn.query(
              `UPDATE sarmut_base_values
               SET value_num = ?, source_type = ?, source_detail_json = ?, effective_date = ?,
                   notes = ?, revision_no = revision_no + 1, revision_reason = ?,
                   published_by = ?, published_at = NOW(), updated_by = ?
               WHERE id = ?`,
              [
                valueNum,
                sourceType,
                sourceDetailJson,
                effectiveDate,
                notes,
                trimmedReason,
                actor,
                actor,
                existing.id,
              ],
            );
            revisedIds.push(existing.id);
          }
        } else {
          await conn.query(
            `INSERT INTO sarmut_base_values
               (period, parameter_id, value_num, source_type, source_detail_json, effective_date, notes, status, revision_no, revision_reason, published_by, published_at, updated_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'PUBLISHED', 1, ?, ?, NOW(), ?)
             ON DUPLICATE KEY UPDATE
               value_num = VALUES(value_num),
               source_type = VALUES(source_type),
               source_detail_json = VALUES(source_detail_json),
               effective_date = VALUES(effective_date),
               notes = VALUES(notes),
               status = 'PUBLISHED',
               revision_reason = COALESCE(VALUES(revision_reason), revision_reason),
               published_by = VALUES(published_by),
               published_at = NOW(),
               updated_by = VALUES(updated_by)`,
            [
              period,
              paramId,
              valueNum,
              sourceType,
              sourceDetailJson,
              effectiveDate,
              notes,
              trimmedReason,
              actor,
              actor,
            ],
          );
          if (existing?.id) draftIds.push(existing.id);
        }
      }
    }

    let query = `
      SELECT v.*, p.param_code, p.param_name
      FROM sarmut_base_values v
      INNER JOIN sarmut_base_parameters p ON p.id = v.parameter_id AND p.is_active = 1
      WHERE v.period = ? AND v.value_num IS NOT NULL
    `;
    const params = [period];
    if (Array.isArray(parameterIds) && parameterIds.length > 0) {
      const cleanIds = parameterIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (cleanIds.length > 0) {
        query += ' AND v.parameter_id IN (?)';
        params.push(cleanIds);
      }
    }

    const [rows] = await conn.query(query, params);
    candidates = rows;
    if (candidates.length === 0) {
      const err = new Error(`Belum ada nilai parameter yang terisi untuk dipublikasikan pada periode ${period}.`);
      err.status = 400;
      throw err;
    }

    const remainingDraftIds = candidates.filter((c) => c.status !== 'PUBLISHED').map((c) => c.id);
    if (remainingDraftIds.length > 0) {
      await conn.query(
        `UPDATE sarmut_base_values
         SET status = 'PUBLISHED',
             published_by = ?,
             published_at = NOW(),
             revision_reason = COALESCE(?, revision_reason),
             updated_by = ?
         WHERE id IN (?)`,
        [actor, trimmedReason, actor, remainingDraftIds],
      );
      draftIds.push(...remainingDraftIds);
    }

    // Jika tidak ada draft baru maupun revisi item spesifik, barulah publikasi ulang eksplisit dengan alasan menaikkan revisi
    const revisedSet = new Set(revisedIds);
    republishedIds = candidates
      .filter((c) => c.status === 'PUBLISHED' && !revisedSet.has(c.id))
      .map((c) => c.id);

    if (
      pendingItems.length === 0 &&
      remainingDraftIds.length === 0 &&
      republishedIds.length > 0 &&
      trimmedReason
    ) {
      await conn.query(
        `UPDATE sarmut_base_values
         SET revision_no = revision_no + 1,
             revision_reason = ?,
             published_by = ?,
             published_at = NOW(),
             updated_by = ?
         WHERE id IN (?)`,
        [trimmedReason, actor, actor, republishedIds],
      );
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  await recordAuditLog({
    req,
    action: 'PUBLISH_PERIOD',
    entityType: 'SARMUT_BASE_DATA',
    period,
    summary: `Publikasikan ${candidates.length} data dasar sasaran mutu periode ${period}`,
    after: {
      published_count: candidates.length,
      newly_published: draftIds.length,
      revised_count: revisedIds.length,
      republished: republishedIds.length,
      revision_reason: trimmedReason,
      items: candidates.map((c) => ({
        param_code: c.param_code,
        value_num: Number(c.value_num),
      })),
    },
  });

  return getManageData({ period });
}

export async function unpublishPeriod({ period, reason = '' } = {}, req = null) {
  if (!isValidPeriod(period)) {
    const err = new Error('Format periode tidak valid. Gunakan YYYY-MM.');
    err.status = 400;
    throw err;
  }
  const trimmedReason = String(reason || '').trim().slice(0, 500);
  if (!trimmedReason) {
    const err = new Error('Alasan pembatalan publikasi wajib diisi.');
    err.status = 400;
    throw err;
  }

  const actor = String(req?.user?.username || 'finance');
  const [result] = await pool.query(
    `UPDATE sarmut_base_values
     SET status = 'DRAFT', revision_reason = ?, updated_by = ?
     WHERE period = ? AND status = 'PUBLISHED'`,
    [trimmedReason, actor, period],
  );

  await recordAuditLog({
    req,
    action: 'UNPUBLISH_PERIOD',
    entityType: 'SARMUT_BASE_DATA',
    period,
    summary: `Tarik kembali publikasi periode ${period} (${result.affectedRows} item): ${trimmedReason}`,
    after: { affected_rows: result.affectedRows, reason: trimmedReason },
  });

  return getManageData({ period });
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const json = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPreviousMonthRevenueReference(period, authHeader = '') {
  const targetRevenuePeriod = previousPeriod(period);
  const range = periodDateRange(targetRevenuePeriod);
  const baseRoot = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
  const odooBase = String(process.env.ODOO_API_URL || `${baseRoot}/odoo/api`).replace(/\/+$/, '');
  const timeoutMs = Number(process.env.ODOO_API_TIMEOUT_MS || 12000);

  const headers = {
    Accept: 'application/json',
    ...(authHeader ? { Authorization: authHeader } : {}),
  };

  // 1. Try live Odoo P&L API for previous month
  try {
    const url = `${odooBase}/accounts/profit-loss?date_from=${range.dateFrom}&date_to=${range.dateTo}`;
    const { ok, json } = await fetchJsonWithTimeout(url, { headers }, timeoutMs);
    if (ok && json) {
      const payload = json?.data || json;
      const pnlPeriods = Array.isArray(payload?.periods) ? payload.periods : [];
      const exactRow = pnlPeriods.find((p) => String(p?.period || '') === targetRevenuePeriod);
      const summaryRevenue = Number(
        exactRow?.revenue ?? payload?.summary?.revenue ?? payload?.summary?.total_revenue ?? NaN,
      );
      if (Number.isFinite(summaryRevenue) && summaryRevenue > 0) {
        return {
          found: true,
          value_num: Number(summaryRevenue.toFixed(2)),
          source_type: 'ODOO_REVENUE',
          message: `Realisasi omset periode ${targetRevenuePeriod} dari Odoo Profit & Loss.`,
          source_detail: {
            revenue_period: targetRevenuePeriod,
            date_from: range.dateFrom,
            date_to: range.dateTo,
            provider: 'ODOO_PNL_LIVE',
          },
        };
      }
    }
  } catch {
    // fallback ke tabel lokal
  }

  // 2. Fallback to local `periods` table in backend-bsc-provider
  const [[periodRow]] = await pool.query(
    `SELECT period, revenue_actual_idr FROM periods WHERE period = ? LIMIT 1`,
    [targetRevenuePeriod],
  );
  if (periodRow && Number(periodRow.revenue_actual_idr) > 0) {
    return {
      found: true,
      value_num: Number(Number(periodRow.revenue_actual_idr).toFixed(2)),
      source_type: 'ODOO_REVENUE',
      message: `Realisasi omset periode ${targetRevenuePeriod} dari snapshot BSC Provider (tabel periods).`,
      source_detail: {
        revenue_period: targetRevenuePeriod,
        provider: 'BSC_PERIODS_SNAPSHOT',
      },
    };
  }

  // 3. Fallback to `finance_coa_snapshots` CoA 4101
  const [[coaRow]] = await pool.query(
    `SELECT amount_idr FROM finance_coa_snapshots WHERE period = ? AND coa_code = '4101' LIMIT 1`,
    [targetRevenuePeriod],
  );
  if (coaRow && Number(coaRow.amount_idr) > 0) {
    return {
      found: true,
      value_num: Number(Number(coaRow.amount_idr).toFixed(2)),
      source_type: 'ODOO_REVENUE',
      message: `Realisasi penjualan (CoA 4101) periode ${targetRevenuePeriod} dari snapshot lokal.`,
      source_detail: {
        revenue_period: targetRevenuePeriod,
        provider: 'BSC_COA_SNAPSHOT',
      },
    };
  }

  return {
    found: false,
    value_num: null,
    source_type: 'ODOO_REVENUE',
    message: `Data omset untuk bulan sebelumnya (${targetRevenuePeriod}) belum ditemukan di Odoo maupun snapshot lokal. Silakan input manual.`,
    source_detail: {
      revenue_period: targetRevenuePeriod,
      provider: 'NOT_FOUND',
    },
  };
}

async function fetchPoLinePoolForWindow({ period, lookbackMonths = 6, authHeader = '' }) {
  const cacheKey = `${period}:${lookbackMonths}`;
  const cached = poLinesCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const baseRoot = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
  const purchasingBase = String(
    process.env.PURCHASING_API_URL || `${baseRoot}/purchasing/api`,
  ).replace(/\/+$/, '');
  const timeoutMs = Math.min(10000, Number(process.env.HEW_API_TIMEOUT_MS || 9000));

  let tokenHeader = authHeader;
  if (!tokenHeader) {
    try {
      const token = await loginHewMain();
      if (token) tokenHeader = `Bearer ${token}`;
    } catch {
      // proceed without token if service login not configured
    }
  }

  const headers = {
    Accept: 'application/json',
    ...(tokenHeader ? { Authorization: tokenHeader } : {}),
  };

  let listRes;
  try {
    listRes = await fetchJsonWithTimeout(`${purchasingBase}/po`, { headers }, timeoutMs);
  } catch (err) {
    return {
      ok: false,
      error: `Gagal menghubungi Purchasing API (${err.message || 'timeout'}).`,
      scanned_po_count: 0,
      entries: [],
    };
  }

  if (!listRes.ok || !listRes.json) {
    return {
      ok: false,
      error: `Purchasing API mengembalikan status HTTP ${listRes.status}.`,
      scanned_po_count: 0,
      entries: [],
    };
  }

  const rawPos = Array.isArray(listRes.json?.data)
    ? listRes.json.data
    : Array.isArray(listRes.json)
      ? listRes.json
      : [];

  const minPeriod = shiftPeriod(period, -Math.max(1, Math.min(12, Number(lookbackMonths) || 6)));
  const maxDate = periodDateRange(period)?.dateTo || `${period}-31`;
  const minDate = `${minPeriod}-01`;

  const candidatePos = rawPos
    .filter((po) => {
      const state = String(po?.odoo_state || po?.status_odoo || po?.status || '').toLowerCase();
      if (state === 'cancel' || state === 'cancelled') return false;
      const d = String(po?.tanggal_po || po?.date_order || '').slice(0, 10);
      if (!d) return true;
      return d >= minDate && d <= maxDate;
    })
    .sort((a, b) =>
      String(b?.tanggal_po || b?.date_order || '').localeCompare(
        String(a?.tanggal_po || a?.date_order || ''),
      ),
    )
    .slice(0, 60);

  const entries = [];
  const needDetail = [];

  for (const po of candidatePos) {
    const inline = extractPoLineEntries(po, null);
    if (inline.length > 0) {
      entries.push(...inline);
    } else if (po?.id !== undefined && po?.id !== null) {
      needDetail.push(po);
    }
  }

  // Hydrate PO details in bounded batches (concurrency 6)
  const batchSize = 6;
  for (let i = 0; i < needDetail.length; i += batchSize) {
    const batch = needDetail.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (po) => {
        try {
          const detailRes = await fetchJsonWithTimeout(
            `${purchasingBase}/po/${encodeURIComponent(po.id)}`,
            { headers },
            6000,
          );
          if (detailRes.ok && detailRes.json) {
            return extractPoLineEntries(po, detailRes.json);
          }
        } catch {
          // ignore individual PO fetch failure
        }
        return [];
      }),
    );
    for (const lines of results) {
      entries.push(...lines);
    }
  }

  const result = {
    ok: true,
    error: null,
    scanned_po_count: candidatePos.length,
    window: { from: minDate, to: maxDate },
    entries,
  };
  poLinesCache.set(cacheKey, { data: result, expiresAt: Date.now() + PO_CACHE_TTL_MS });
  return result;
}

export async function fetchOdooReferences(
  { period = '', parameterIds = null, lookbackMonths = 6 } = {},
  req = null,
) {
  const selectedPeriod = isValidPeriod(period) ? String(period).trim() : currentPeriodString();
  const authHeader = req?.headers?.authorization || '';

  const allActive = await listParameters({ includeInactive: false });
  const targetParams =
    Array.isArray(parameterIds) && parameterIds.length > 0
      ? allActive.filter((p) => parameterIds.map(Number).includes(p.id))
      : allActive.filter((p) => p.source_mode !== 'MANUAL');

  const needsRevenue = targetParams.some((p) => p.source_mode === 'AUTO_ODOO_REVENUE');
  const needsPo = targetParams.some((p) => p.source_mode === 'AUTO_PO_REFERENCE');

  const [revenueRef, poPool] = await Promise.all([
    needsRevenue ? fetchPreviousMonthRevenueReference(selectedPeriod, authHeader) : Promise.resolve(null),
    needsPo ? fetchPoLinePoolForWindow({ period: selectedPeriod, lookbackMonths, authHeader }) : Promise.resolve(null),
  ]);

  const references = {};

  for (const param of targetParams) {
    if (param.source_mode === 'AUTO_ODOO_REVENUE') {
      references[param.id] = {
        parameter_id: param.id,
        param_code: param.param_code,
        source_mode: param.source_mode,
        ...(revenueRef || { found: false, value_num: null, message: 'Tidak ada data omset.' }),
      };
    } else if (param.source_mode === 'AUTO_PO_REFERENCE') {
      if (!poPool || !poPool.ok) {
        references[param.id] = {
          parameter_id: param.id,
          param_code: param.param_code,
          source_mode: param.source_mode,
          found: false,
          value_num: null,
          message: poPool?.error || 'Tidak dapat memuat data PO.',
          po_summary: null,
        };
        continue;
      }

      const keywords = parseKeywords(param.source_query || param.param_name);
      const summary = summarizePoMatches(poPool.entries, keywords, selectedPeriod);

      references[param.id] = {
        parameter_id: param.id,
        param_code: param.param_code,
        source_mode: param.source_mode,
        found: summary.matched_count > 0,
        value_num: summary.latest_price,
        weighted_avg_price: summary.weighted_avg_price,
        source_type: 'ODOO_PO_REF',
        keywords,
        message:
          summary.matched_count > 0
            ? `Ditemukan ${summary.matched_count} baris PO cocok (satuan PO: ${summary.primary_uom}). Pastikan kesesuaian satuan dengan "${param.unit}" sebelum menerapkan.`
            : `Tidak ditemukan item PO dengan kata kunci "${keywords.join(', ')}" dalam ${lookbackMonths} bulan terakhir. Silakan input manual.`,
        po_summary: summary,
        source_detail:
          summary.matched_count > 0
            ? {
                po_number: summary.latest_po_number,
                po_date: summary.latest_po_date,
                vendor: summary.latest_vendor,
                po_uom: summary.primary_uom,
                latest_price: summary.latest_price,
                weighted_avg_price: summary.weighted_avg_price,
                matched_count: summary.matched_count,
              }
            : null,
      };
    }
  }

  return {
    period: selectedPeriod,
    prev_period: previousPeriod(selectedPeriod),
    po_scan_meta: poPool
      ? {
          ok: poPool.ok,
          scanned_po_count: poPool.scanned_po_count,
          window: poPool.window || null,
          error: poPool.error || null,
        }
      : null,
    references,
  };
}
