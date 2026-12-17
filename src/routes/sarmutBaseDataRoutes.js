import express from 'express';
import { requireJwtAuth } from '../middleware/jwtAuth.js';
import {
  attachBscScope,
  canManageFinanceData,
  createRequireFinanceManageAccess,
} from '../services/accessScopeService.js';
import {
  copyFromPreviousMonth,
  createParameter,
  fetchOdooReferences,
  getManageData,
  getPublishedData,
  listParameters,
  publishPeriod,
  savePeriodDrafts,
  unpublishPeriod,
  updateParameter,
} from '../services/sarmutBaseDataService.js';

const router = express.Router();
const requireFinanceManageAccess = createRequireFinanceManageAccess(
  'Akses ditolak: hanya departemen Finance (F&A) atau admin berwenang yang dapat mengelola & mempublikasikan data dasar.',
);

router.use(requireJwtAuth);
router.use(attachBscScope);

/**
 * GET /api/sarmut-base-data/published
 * Akses baca (semua departemen) untuk melihat data dasar sasaran mutu yang sudah PUBLISHED.
 */
router.get('/published', async (req, res, next) => {
  try {
    const data = await getPublishedData({
      period: req.query.period || '',
      category: req.query.category || 'ALL',
      search: req.query.search || '',
      historyMonths: req.query.history_months || 6,
    });
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/sarmut-base-data/parameters
 * Daftar master parameter (non-Finance hanya melihat parameter aktif).
 */
router.get('/parameters', async (req, res, next) => {
  try {
    const wantsInactive = String(req.query.include_inactive || '') === '1';
    const includeInactive = wantsInactive && canManageFinanceData(req.bscScope);
    const data = await listParameters({ includeInactive });
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/sarmut-base-data/manage
 * Workspace khusus Finance (F&A) & Admin untuk input, cek referensi, dan publikasi.
 */
router.get('/manage', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await getManageData({ period: req.query.period || '' });
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

router.post('/parameters', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await createParameter(req.body || {}, req);
    res.status(201).json({ status: true, message: 'Parameter berhasil ditambahkan.', data });
  } catch (err) {
    next(err);
  }
});

router.put('/parameters/:id', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await updateParameter(req.params.id, req.body || {}, req);
    res.json({ status: true, message: 'Parameter berhasil diperbarui.', data });
  } catch (err) {
    next(err);
  }
});

router.put('/values/draft', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await savePeriodDrafts(
      {
        period: req.body?.period,
        items: req.body?.items,
        revisionReason: req.body?.revision_reason || '',
      },
      req,
    );
    res.json({ status: true, message: 'Perubahan nilai berhasil disimpan.', data });
  } catch (err) {
    next(err);
  }
});

router.post('/values/copy-previous', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await copyFromPreviousMonth(
      {
        period: req.body?.period,
        overwriteDrafts: Boolean(req.body?.overwrite_drafts),
      },
      req,
    );
    res.json({
      status: true,
      message: `Berhasil menyalin ${data.copy_result.copied_count} data dari periode ${data.copy_result.from_period}.`,
      data,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/references/fetch', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await fetchOdooReferences(
      {
        period: req.body?.period,
        parameterIds: req.body?.parameter_ids || null,
        lookbackMonths: req.body?.lookback_months || 6,
      },
      req,
    );
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

router.post('/values/publish', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await publishPeriod(
      {
        period: req.body?.period,
        parameterIds: req.body?.parameter_ids || null,
        items: Array.isArray(req.body?.items) ? req.body.items : null,
        revisionReason: req.body?.revision_reason || '',
      },
      req,
    );
    res.json({ status: true, message: 'Data dasar sasaran mutu berhasil dipublikasikan.', data });
  } catch (err) {
    next(err);
  }
});

router.post('/values/unpublish', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await unpublishPeriod(
      {
        period: req.body?.period,
        reason: req.body?.reason || '',
      },
      req,
    );
    res.json({ status: true, message: 'Publikasi periode berhasil ditarik kembali ke Draft.', data });
  } catch (err) {
    next(err);
  }
});

export default router;
