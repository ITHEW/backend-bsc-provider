import crypto from 'node:crypto';
import pool from '../db/pool.js';

/**
 * Nilai demo realistis untuk KPI yang masih berstatus 'Belum Dinilai'
 * atau belum diisi di server produksi https://herbaemas.com.
 * Data asli yang sudah terisi (misal GA & PROD live) tetap dipertahankan.
 */
const DEMO_OVERRIDES_BY_CODE = {
  // 5 CORPORATE
  'CORP-2026-001': { actual: 105430000000, achievement_pct: 81.1, status: 'Waspada', note: 'Demo BSC · YTD Revenue CoA 41100000' },
  'CORP-2026-002': { actual: 16.5, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · Sinkron Finance NPM' },
  'CORP-2026-003': { actual: 12.6, achievement_pct: 84.0, status: 'Waspada', note: 'Demo BSC · Sinkron Finance ROA' },
  'CORP-2026-004': { actual: 94.0, achievement_pct: 94.0, status: 'Waspada', note: 'Demo BSC · Indeks Kepuasan Pelanggan' },
  'CORP-2026-005': { actual: 91.5, achievement_pct: 91.5, status: 'Waspada', note: 'Demo BSC · Realisasi Budget Program Dept' },

  // ENG (2 CoA + 1 Inisiatif)
  'ENG-SM-2026-001': { actual: 92.5, achievement_pct: 92.5, status: 'Waspada', note: 'Demo BSC · Preventive Maintenance & JO' },
  'ENG-SM-2026-002': { actual: 96.4, achievement_pct: 96.4, status: 'Waspada', note: 'Demo BSC · Realisasi CoA 51100443 Sparepart' },
  'ENG-SM-2026-003': { actual: 100.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · Inisiatif HACCP/PRP/CCP' },

  // GA
  'GA-SM-2026-001': { actual: 0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · Zero LTI (Inisiatif K3)' },
  'GA-SM-2026-002': { actual: 0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · Zero PAK (Inisiatif HSE)' },
  'GA-SM-2026-003': { actual: 0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · Zero Komplain & Limbah CoA 51100432' },
  'GA-SM-2026-005': { actual: 100.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · 100% Legalitas OSS/BPOM Aktif' },
  'GA-SM-2026-006': { actual: 95.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · Maintenance Aset CoA 51100461/63110023' },

  // HX (2 CoA Driver Produktivitas)
  'HX-SM-2026-001': { actual: 91.0, achievement_pct: 91.0, status: 'Waspada', note: 'Demo BSC · Evaluasi Training CoA 61100121' },
  'HX-SM-2026-002': { actual: 88.5, achievement_pct: 88.5, status: 'Waspada', note: 'Demo BSC · Assessment & Rasio BTKTL/Lembur' },

  // MR (3 Inisiatif)
  'MR-SM-2026-001': { actual: 100.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · Monitoring Sistem Manajemen' },
  'MR-SM-2026-002': { actual: 95.0, achievement_pct: 95.0, status: 'Waspada', note: 'Demo BSC · Internal Audit ISO/CPOTB' },
  'MR-SM-2026-003': { actual: 100.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · HACCP/PRP/CCP Compliance' },

  // PROC (1 Inisiatif + 1 CoA)
  'PROC-SM-2026-001': { actual: 86.0, achievement_pct: 86.0, status: 'Waspada', note: 'Demo BSC · Survei Kepuasan Layanan' },
  'PROC-SM-2026-002': { actual: 93.2, achievement_pct: 93.2, status: 'Waspada', note: 'Demo BSC · OTD Material CoA 51000001/51100900' },

  // PROD (4 CoA + 1 Inisiatif; realisasi live yang sudah terisi tidak ditimpa)
  'PROD-SM-2026-001': { actual: 78.4, achievement_pct: 95.61, status: 'Waspada', note: 'Demo BSC · Produktivitas BTKL CoA 51100200' },
  'PROD-SM-2026-002': { actual: 91.0, achievement_pct: 91.0, status: 'Waspada', note: 'Demo BSC · Idle Time & Gas LPG CoA 51100411' },
  'PROD-SM-2026-003': { actual: 64.5, achievement_pct: 96.27, status: 'Waspada', note: 'Demo BSC · OEE Mesin CoA 51100460' },
  'PROD-SM-2026-004': { actual: 6.4, achievement_pct: 78.13, status: 'Di Bawah Target', note: 'Demo BSC · Reject/Reproses CoA 51000001' },
  'PROD-SM-2026-005': { actual: 100.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · HACCP/PRP/CCP Lini Produksi' },

  // QR&D (3 CoA + 1 Inisiatif)
  'QRND-SM-2026-001': { actual: 86.7, achievement_pct: 86.7, status: 'Waspada', note: 'Demo BSC · 26/30 Formula CoA 63110101' },
  'QRND-SM-2026-002': { actual: 71.4, achievement_pct: 71.4, status: 'Di Bawah Target', note: 'Demo BSC · 5/7 Launching NPD CoA 41100000' },
  'QRND-SM-2026-003': { actual: 96.0, achievement_pct: 96.0, status: 'Waspada', note: 'Demo BSC · Komplain/Reproses CoA 51000002' },
  'QRND-SM-2026-004': { actual: 100.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · HACCP/PRP/CCP Regulasi' },

  // SC (5 CoA + 1 Inisiatif)
  'SC-SM-2026-001': { actual: 0.58, achievement_pct: 86.21, status: 'Waspada', note: 'Demo BSC · Variance Stok CoA 91100091' },
  'SC-SM-2026-002': { actual: 100.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · Efisiensi Logistik CoA 42100002' },
  'SC-SM-2026-003': { actual: 94.5, achievement_pct: 94.5, status: 'Waspada', note: 'Demo BSC · Material Readiness CoA 41100000' },
  'SC-SM-2026-004': { actual: 79.0, achievement_pct: 79.0, status: 'Di Bawah Target', note: 'Demo BSC · Akurasi Forecast CoA 11300010-70' },
  'SC-SM-2026-005': { actual: 100.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · Kerusakan Stok ≤0,5% CoA 91100091' },
  'SC-SM-2026-006': { actual: 100.0, achievement_pct: 100.0, status: 'Tercapai', note: 'Demo BSC · HACCP/PRP/CCP Gudang' },
};

function deterministicSectionDemo(kpiCode, targetValue, unit, bscCategory) {
  const hash = kpiCode.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const ratioPool = [100.0, 100.0, 96.5, 92.0, 88.0, 76.5];
  const ach = ratioPool[hash % ratioPool.length];
  let actual = 0;

  if (Number(targetValue) > 0) {
    actual = Number(((Number(targetValue) * ach) / 100).toFixed(2));
  } else if (String(unit).toLowerCase().includes('kasus') || Number(targetValue) === 0) {
    actual = 0;
  }

  const status = ach >= 100 ? 'Tercapai' : ach >= 80 ? 'Waspada' : 'Di Bawah Target';
  return {
    actual,
    achievement_pct: ach,
    status,
    data_source: bscCategory === 'INITIATIVE' ? 'DEMO_INIT' : 'DEMO_COA',
    note: `Demo BSC · Simulasi ${bscCategory === 'INITIATIVE' ? 'Inisiatif' : 'CoA'} Section`,
  };
}

export async function applyDemoAchievementsForPeriod(period = '2026-10', { includeSections = true } = {}) {
  const conn = await pool.getConnection();
  let updatedCount = 0;
  let preservedLiveCount = 0;

  try {
    await conn.beginTransaction();

    // Sinkronkan referensi NPM & ROA dari finance_ratio_snapshots + YTD Revenue dari periods jika tersedia
    const [ratioRows] = await conn.query(
      `SELECT ratio_code, actual, achievement_pct, status
       FROM finance_ratio_snapshots
       WHERE period = ? AND period_type = 'MONTHLY' AND ratio_code IN ('NPM', 'ROA')`,
      [period],
    );
    const ratioMap = new Map(ratioRows.map((r) => [r.ratio_code, r]));
    const [[periodRow]] = await conn.query('SELECT revenue_ytd_actual_idr FROM periods WHERE period = ? LIMIT 1', [period]);

    const [rows] = await conn.query(
      `SELECT o.id AS objective_id, o.kpi_code, o.scope_type, o.bsc_category, o.unit,
              r.id AS realization_id, r.target, r.actual, r.status, r.data_source
       FROM hris_objectives o
       INNER JOIN hris_objective_realizations r ON r.objective_id = o.id AND r.period = ?
       WHERE o.is_active = 1`,
      [period],
    );

    for (const row of rows) {
      const isLiveFilled =
        row.status !== 'Belum Dinilai' &&
        !['DEMO_COA', 'DEMO_INIT'].includes(String(row.data_source || '').toUpperCase());

      if (isLiveFilled) {
        preservedLiveCount += 1;
        continue;
      }

      if (row.scope_type === 'SECTION' && !includeSections) {
        continue;
      }

      let demo = DEMO_OVERRIDES_BY_CODE[row.kpi_code];
      if (!demo && row.scope_type === 'SECTION') {
        demo = deterministicSectionDemo(row.kpi_code, row.target, row.unit, row.bsc_category);
      }
      if (!demo) continue;

      if (row.kpi_code === 'CORP-2026-001' && periodRow && Number(periodRow.revenue_ytd_actual_idr) > 0) {
        const ytdAct = Number(periodRow.revenue_ytd_actual_idr);
        const tgt = Number(row.target || 130000000000);
        const ach = tgt > 0 ? Math.min(100, Math.round((ytdAct / tgt) * 10000) / 100) : 0;
        demo = {
          ...demo,
          actual: ytdAct,
          achievement_pct: ach,
          status: ach >= 100 ? 'Tercapai' : ach >= 80 ? 'Waspada' : 'Di Bawah Target',
          note: 'Odoo Live · YTD Revenue CoA 41100000',
        };
      } else if (row.kpi_code === 'CORP-2026-002' && ratioMap.has('NPM')) {
        const npm = ratioMap.get('NPM');
        demo = {
          ...demo,
          actual: Number(npm.actual),
          achievement_pct: Number(npm.achievement_pct),
          status: npm.status,
          note: `Odoo Live · CoA NPM (${npm.actual}%)`,
        };
      } else if (row.kpi_code === 'CORP-2026-003' && ratioMap.has('ROA')) {
        const roa = ratioMap.get('ROA');
        demo = {
          ...demo,
          actual: Number(roa.actual),
          achievement_pct: Number(roa.achievement_pct),
          status: roa.status,
          note: `Odoo Live · CoA ROA (${roa.actual}%)`,
        };
      }

      const dataSource = row.bsc_category === 'INITIATIVE' ? 'DEMO_INIT' : 'DEMO_COA';

      await conn.query(
        `UPDATE hris_objective_realizations
         SET actual = ?,
             achievement_pct = ?,
             status = ?,
             data_source = ?,
             evidence_url = ?,
             approval_status = 'APPROVED',
             updated_by = 'demo-seeder'
         WHERE id = ?`,
        [demo.actual, demo.achievement_pct, demo.status, dataSource, demo.note, row.realization_id],
      );
      updatedCount += 1;
    }

    const idempKey = `DEMO-ACH-${period}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    await conn.query(
      `INSERT INTO sync_logs (direction, domain, period, idempotency_key, status, records_count, message)
       VALUES ('INBOUND_HEW', 'HRIS', ?, ?, 'SUCCESS', ?, ?)`,
      [
        period,
        idempKey,
        updatedCount,
        `Seed pencapaian demo periode ${period}: ${updatedCount} sasaran diisi demo, ${preservedLiveCount} data real HEW dipertahankan.`,
      ],
    );

    await conn.commit();

    return {
      period,
      demo_updated_count: updatedCount,
      live_preserved_count: preservedLiveCount,
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
