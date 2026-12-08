import pool from '../db/pool.js';
import { EXCEL_COA_MASTER } from '../db/excelCoaCatalog.js';
import { calculateAchievement } from './scoringService.js';
import { loginHewMain } from './hewMainSyncService.js';

export const EXCEL_OBJECTIVE_METADATA = {
  'CORP-2026-001': {
    coa_codes: ['41100000', '41100002'],
    formula_text: 'Akumulasi Revenue YTD (CoA 41100000) ÷ Target Rp 130 M × 100%',
    key_initiative: 'Ekspansi & pemenuhan service level penjualan produk',
    record_note: 'Odoo Profit & Loss (41100000)',
  },
  'CORP-2026-002': {
    coa_codes: ['41100000', '51000001', '61100102'],
    formula_text: '(Laba Bersih ÷ Revenue) × 100%',
    key_initiative: 'Efisiensi HPP, cost produksi, & pengendalian Opex',
    record_note: 'Odoo P&L Net Profit Margin',
  },
  'CORP-2026-003': {
    coa_codes: ['11110001', '11210000', '11300010', '12210070'],
    formula_text: '(Laba Bersih Disetahunkan ÷ Total Aset) × 100%',
    key_initiative: 'Optimalisasi perputaran aset, persediaan, dan penagihan piutang',
    record_note: 'Odoo P&L & Balance Sheet',
  },
  'ENG-SM-2026-001': {
    coa_codes: ['51100443', '51100460', '63110012'],
    formula_text: 'Realisasi Preventive Maintenance & Penyelesaian JO (Downtime ≤ 3%)',
    key_initiative: 'Preventive Maintenance harian/terjadwal, Uji Kompetensi, Prioritas JO',
    record_note: 'Checklist PM, Kartu Mesin, Rekaman JO',
  },
  'ENG-SM-2026-002': {
    coa_codes: ['51100443', '51100440', '51100460', '63110051'],
    formula_text: 'Realisasi Pembelian Sparepart & Perbaikan ÷ Budget Sparepart × 100%',
    key_initiative: 'Evaluasi dead stock, Safety stock, & Evaluasi vendor bersama Procurement',
    record_note: 'List Inventory, Kartu Stok, Realisasi Anggaran FAT',
  },
  'GA-SM-2026-003': {
    coa_codes: ['51100432', '51100420', '63110060', '81100013'],
    formula_text: 'Jumlah komplain lingkungan (0 Komplain) + Uji IPAL/Emisi + Manifes B3',
    key_initiative: 'Maintenance IPAL, Festronik B3, Penjualan Rongsok, Audit Energi, UKL-UPL',
    record_note: 'LHU Air Limbah, Festronik, Tanda Terima DLH',
  },
  'GA-SM-2026-004': {
    coa_codes: [],
    formula_text: 'Uptime Bulanan Sistem, Jaringan LAN/WAN/WiFi, CCTV, & IP Phone',
    scoring_rules: [
      { op: '>=', value: 98, score: 100 },
      { min: 97, max: 97.99, score: 90 },
      { min: 96, max: 96.99, score: 85 },
      { min: 95, max: 95.99, score: 80 },
      { min: 94, max: 94.99, score: 75 },
      { op: '<', value: 94, score: 60 },
    ],
    key_initiative: 'Monitoring harian server/jaringan, Pemeriksaan CCTV/PABX mingguan, SLA kritis ≤2 jam',
    record_note: 'Dashboard Monitoring, Tiket Insiden, Register Downtime RCA',
  },
  'GA-SM-2026-006': {
    coa_codes: ['51100461', '63110053', '63110054', '63110023', '63110024', '63110025', '63110012'],
    formula_text: 'Realisasi Maintenance Gedung, AC, Aset & Kendaraan ÷ Rencana Maintenance',
    key_initiative: 'Checklist CS, Hygiene, Pest control 2 mingguan, Epoksi lantai, Servis & KIR kendaraan',
    record_note: 'FPU, Jadwal Pemeliharaan Aset, Laporan Budgeting GA',
  },
  'HX-SM-2026-001': {
    coa_codes: ['61100121', '61100120', '51100200', '61100102'],
    formula_text: 'Realisasi Evaluasi Pelatihan & TNA ÷ Program Pelatihan',
    key_initiative: 'Training sesuai TNA, Rekrutmen sesuai SLA jabatan, Matriks Kompetensi',
    record_note: 'Jadwal Pelatihan, Form Permintaan Karyawan, Matriks Kompetensi',
  },
  'HX-SM-2026-002': {
    coa_codes: ['61100112', '61100122', '51100301', '61100102'],
    formula_text: 'Absensi (<2%), Turnover (<2%), Overtime (<3 jam/hr), & Zero Complain Gaji',
    key_initiative: 'Mapping manpower, MCU, Bipartit, Review KPI, Kontrol Lembur & BPJS',
    record_note: 'Rekap Absensi, Rekap MCU, Laporan Gaji & RBOP',
  },
  'PROC-SM-2026-002': {
    coa_codes: ['51000001', '51100900', '51100940', '51100960', '21100010'],
    formula_text: 'Ketepatan Kedatangan Material sesuai Jadwal PO (≥ 95%)',
    key_initiative: 'Follow-up PO, Audit Supplier, Pengembangan Database Supplier',
    record_note: 'PO Material, GRN, Evaluasi Vendor',
  },
  'PROD-SM-2026-001': {
    coa_codes: ['51100200', '51100301', '51100302', '51100303', '51100304', '51100306', '51100307', '51100310', '51100312'],
    formula_text: 'Hasil Produksi ÷ Biaya Tenaga Kerja Langsung & Tidak Langsung (BTKL + BTKTL)',
    key_initiative: 'Increase Capacity, Upskilling PIC, VSM/Katakuri, Akurasi IoT Output Mesin',
    record_note: 'Productivity Report, VSM Mapping, IoT Record',
  },
  'PROD-SM-2026-002': {
    coa_codes: ['51100200', '51100411', '51100430', '51100440'],
    formula_text: 'Idle Time Internal Maksimal 8% & Efisiensi Gas/Sanitasi/Perlengkapan',
    key_initiative: 'Subtitusi shrink tunnel, Kaizen gas 2,4->2,3 tabung, Validasi chemical, Optimasi kain perca',
    record_note: 'Data Idle Time Bulanan, Realisasi Budget Gas/Chemical/Perca',
  },
  'PROD-SM-2026-003': {
    coa_codes: ['51100460', '51100400', '51000001'],
    formula_text: 'Availability × Performance × Quality Rate Mesin Produksi (Target 67%)',
    key_initiative: 'Autonomous maintenance, Assessment key person per 3 bulan, Zero kelalaian mesin',
    record_note: 'Log OEE Mesin, Matrix Kompetensi, Laporan Investigasi',
  },
  'PROD-SM-2026-004': {
    coa_codes: ['51000001'],
    formula_text: 'CoA Biaya Reject / HPP ≤ 2% & Yield Produk per Bets ≥ 97%',
    scoring_rules: [
      { op: '<=', value: 2, score: 100 },
      { op: '>', value: 2, score: 75 },
    ],
    key_initiative: 'Reduce rejection, Buat CoA khusus Biaya Reject Proses & ubah proses consume',
    record_note: 'MRP Reject Rate, Daya Yield per Bets',
  },
  'QRND-SM-2026-001': {
    coa_codes: ['63110101', '51100600', '63110103', '63110106', '63110112', '63110114'],
    formula_text: 'Realisasi Formula Selesai ÷ Target 30 Formula Terdokumentasi',
    key_initiative: 'Study Preformulasi, Trial Skala Lab, Panel Produk, Study Stabilitas',
    record_note: 'Monitoring Product Development & Kemasan',
  },
  'QRND-SM-2026-002': {
    coa_codes: ['41100000', '51000001', '61000010', '63110103', '63110106'],
    formula_text: 'Jumlah NPD Terregistrasi & Launching ÷ Target 7 Produk Baru (Kontribusi 4% Omset)',
    key_initiative: 'Dossier Registrasi NIE BPOM, Transfer Technology, Launching NPD',
    record_note: 'Dokumen NIE, CPB & Master Formula, Product Knowledge',
  },
  'QRND-SM-2026-003': {
    coa_codes: ['51000002', '51100600', '51100900'],
    formula_text: '0 Komplain Kualitas Internal & Maksimal 1 Reproses Quality Issue per Kuartal',
    key_initiative: 'Pemastian capability process, Evaluasi penyimpangan, Klarifikasi & CAPA',
    record_note: 'Laporan PMP, Logbook DR/CAPA/Retur/Compliance',
  },
  'SC-SM-2026-001': {
    coa_codes: ['91100091', '11300010', '11300020', '11300040'],
    formula_text: '1 - ((Selisih Actual SO vs Stock Sistem) ÷ Stok Sistem) × 100% (Target ≤ 0,5%)',
    key_initiative: 'Cycle count rutin, Rekonsiliasi selisih, Kedisiplinan input H+0',
    record_note: 'Berita Acara Stock Opname, Laporan Selisih Stok',
  },
  'SC-SM-2026-002': {
    coa_codes: ['42100002', '42100006', '41100000'],
    formula_text: '(Total Biaya Logistik 42100002+42100006 ÷ Total Revenue 41100000) × 100% (< 0,5%)',
    key_initiative: 'Optimasi freight per armada, Rasio Cost Rp/Pcs, Penyusunan SPM',
    record_note: 'Laporan OA Logistik & P&L 42100002',
  },
  'SC-SM-2026-003': {
    coa_codes: ['41100000', '11300010', '11300020', '11300040'],
    formula_text: '(Jumlah Supply Terkirim Tepat Waktu ÷ Total Demand) × 100% (≥ 95–99%)',
    key_initiative: 'Follow-up PO H-7, Konfirmasi jadwal kirim, Supplier Scorecard bulanan',
    record_note: 'Laporan OTD Supplier, GRN, Supplier Scorecard',
  },
  'SC-SM-2026-004': {
    coa_codes: ['11300010', '11300020', '11300030', '11300040', '11300070'],
    formula_text: 'Perbandingan Persediaan vs Average Sales per SKU (≤ 60 hari & Akurasi ≥ 81%)',
    key_initiative: 'Rapat S&OP bulanan bersama Sales & Marketing, Revisi Forecast berbasis data',
    record_note: 'Laporan Inventory Turnover, Forecast Accuracy, Notulen S&OP',
  },
  'SC-SM-2026-005': {
    coa_codes: ['91100091', '63110033', '63110035', '63110036', '63110039'],
    formula_text: 'Variance Kerusakan Penyimpanan RM, PM, FG ≤ 0,5%',
    key_initiative: 'Sanitasi gudang, Pemeliharaan gudang & suhu penyimpanan, Audit cycle count',
    record_note: 'Berita Acara Kerusakan/Penyesuaian Persediaan',
  },
};

export async function seedCoaMasterAndExcelRules() {
  const conn = await pool.getConnection();
  let coaUpserted = 0;
  let objEnriched = 0;

  try {
    await conn.beginTransaction();

    for (const item of EXCEL_COA_MASTER) {
      await conn.query(
        `INSERT INTO coa_master (coa_code, coa_name, statement_type, account_group, owner_depts_json, notes, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE
           coa_name = VALUES(coa_name),
           statement_type = VALUES(statement_type),
           account_group = VALUES(account_group),
           owner_depts_json = IF(owner_depts_json IS NULL, VALUES(owner_depts_json), owner_depts_json),
           notes = COALESCE(notes, VALUES(notes))`,
        [
          item.coa_code,
          item.coa_name,
          item.statement_type,
          item.account_group,
          JSON.stringify(item.owner_depts || []),
          item.notes || null,
        ],
      );
      coaUpserted += 1;
    }

    for (const [kpiCode, meta] of Object.entries(EXCEL_OBJECTIVE_METADATA)) {
      const [res] = await conn.query(
        `UPDATE hris_objectives
         SET coa_codes_json = COALESCE(coa_codes_json, ?),
             formula_text = COALESCE(formula_text, ?),
             scoring_rules_json = COALESCE(scoring_rules_json, ?),
             key_initiative = COALESCE(key_initiative, ?),
             record_note = COALESCE(record_note, ?)
         WHERE kpi_code = ?`,
        [
          JSON.stringify(meta.coa_codes || []),
          meta.formula_text || null,
          meta.scoring_rules ? JSON.stringify(meta.scoring_rules) : null,
          meta.key_initiative || null,
          meta.record_note || null,
          kpiCode,
        ],
      );
      if (res.affectedRows > 0) objEnriched += 1;
    }

    // Normalisasi metadata Section yang kosong (mis. GA-B17 -> HSE, QRD-B30 -> R&D, QRD-B33 -> QC LAB)
    // dan tandai SECTION tanpa CoA menjadi INITIATIVE agar tidak tercampur dengan Objective CoA.
    const sectionBackfills = [
      ['GA-B17-%', 'HSE'],
      ['GA-B15-%', 'GENERAL AFFAIR'],
      ['QRD-B30-%', 'R&D'],
      ['QRD-B33-%', 'QC LAB'],
    ];
    let sectionsNormalized = 0;
    for (const [pattern, label] of sectionBackfills) {
      const [secRes] = await conn.query(
        `UPDATE hris_objectives
         SET section_name = ?
         WHERE kpi_code LIKE ? AND (section_name IS NULL OR section_name = '')`,
        [label, pattern],
      );
      sectionsNormalized += secRes.affectedRows;
    }

    const [catRes] = await conn.query(
      `UPDATE hris_objectives
       SET bsc_category = 'INITIATIVE'
       WHERE scope_type = 'SECTION'
         AND bsc_category = 'COA_OBJECTIVE'
         AND (coa_codes_json IS NULL OR JSON_LENGTH(coa_codes_json) = 0)`,
    );

    await conn.commit();
    return {
      coa_upserted: coaUpserted,
      objectives_enriched: objEnriched,
      sections_normalized: sectionsNormalized,
      section_categories_cleaned: catRes.affectedRows,
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Mengambil saldo akun detail dari Odoo 18.0+e dan menyusun ringkasan CoA real per sasaran mutu.
 */
export async function fetchOdooCoaBalancesForPeriod(period) {
  const [y, m] = period.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const dateFrom = `${period}-01`;
  const dateTo = `${period}-${String(lastDay).padStart(2, '0')}`;

  const baseRoot = String(process.env.HEW_API_BASE_URL || 'https://herbaemas.com').replace(/\/+$/, '');
  const odooBase = String(process.env.ODOO_API_URL || `${baseRoot}/odoo/api`).replace(/\/+$/, '');
  const timeoutMs = Number(process.env.ODOO_API_TIMEOUT_MS || 15000);

  const token = await loginHewMain({
    baseUrl: baseRoot,
    username: process.env.HEW_API_USERNAME,
    password: process.env.HEW_API_PASSWORD,
    timeoutMs,
  });

  const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
  const qs = new URLSearchParams({ date_from: dateFrom, date_to: dateTo, period: 'monthly' });
  const qsYtd = new URLSearchParams({ date_from: `${y}-01-01`, date_to: dateTo, period: 'monthly' });

  const [pnlRes, bsRes, pnlYtdRes] = await Promise.all([
    fetch(`${odooBase}/accounts/profit-loss?${qs}`, { headers }),
    fetch(`${odooBase}/accounts/balance-sheet?${qs}`, { headers }),
    fetch(`${odooBase}/accounts/profit-loss?${qsYtd}`, { headers }),
  ]);

  if (!pnlRes.ok || !bsRes.ok) {
    throw new Error(`Odoo API gagal (${pnlRes.status}/${bsRes.status})`);
  }

  const [pnlJson, bsJson, pnlYtdJson] = await Promise.all([pnlRes.json(), bsRes.json(), pnlYtdRes.json()]);

  const coaByCode = new Map();
  for (const a of (pnlJson?.data?.accounts || [])) {
    if (a?.code) {
      coaByCode.set(String(a.code).trim(), {
        code: String(a.code).trim(),
        name: a.name,
        amount: Number(a.amount ?? a.balance ?? 0),
        statement: 'PNL',
      });
    }
  }
  for (const a of (bsJson?.data?.accounts || [])) {
    if (a?.code) {
      coaByCode.set(String(a.code).trim(), {
        code: String(a.code).trim(),
        name: a.name,
        amount: Math.abs(Number(a.amount ?? a.raw_balance ?? a.balance ?? 0)),
        statement: 'BALANCE_SHEET',
      });
    }
  }

  return {
    period,
    pnlSummary: pnlJson?.data?.summary || {},
    pnlMargins: pnlJson?.data?.margins || {},
    pnlYtdSummary: pnlYtdJson?.data?.summary || {},
    bsSummary: bsJson?.data?.summary || {},
    coaByCode,
  };
}

function parseJsonVal(val, fallback = null) {
  if (val === null || val === undefined || val === '') return fallback;
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

export async function attachOdooCoaContextToObjectives(period, objectives) {
  const odooData = await fetchOdooCoaBalancesForPeriod(period);
  const revenue = Number(odooData.pnlSummary.revenue || 0);
  const netProfit = Number(odooData.pnlSummary.net_profit || 0);
  const totalAssets = Number(odooData.bsSummary.total_assets || 0);
  const ytdRevenue = Number(odooData.pnlYtdSummary.revenue || revenue);

  const [existingReals] = await pool.query(
    'SELECT objective_id, target, notes, data_source FROM hris_objective_realizations WHERE period = ?',
    [period],
  );
  const existingByObjId = new Map(existingReals.map((r) => [Number(r.objective_id), r]));

  const conn = await pool.getConnection();
  let updatedCount = 0;

  try {
    await conn.beginTransaction();

    for (const obj of objectives) {
      const linkedCodes = parseJsonVal(obj.coa_codes_json, []);
      if (!Array.isArray(linkedCodes) || !linkedCodes.length) continue;

      const scoringRules = parseJsonVal(obj.scoring_rules_json, null);
      const existingReal = existingByObjId.get(Number(obj.id)) || null;
      const configuredTarget = Number(existingReal?.target || obj.default_target || 0);

      let totalCoaIdr = 0;
      let nonRevenueCoaIdr = 0;
      const breakdown = [];
      for (const code of linkedCodes) {
        const strCode = String(code).trim();
        const hit = odooData.coaByCode.get(strCode);
        if (hit) {
          const amt = Number(hit.amount || 0);
          totalCoaIdr += amt;
          if (strCode !== '41100000' && strCode !== '41100002') {
            nonRevenueCoaIdr += amt;
          }
          breakdown.push(`${hit.code}: Rp ${Math.round(amt).toLocaleString('id-ID')}`);
        }
      }

      const pctOfRevNote = revenue > 0 && nonRevenueCoaIdr > 0
        ? ` (${(Math.round((nonRevenueCoaIdr / revenue) * 10000) / 100).toFixed(2)}% vs Rev)`
        : '';
      const coaNote = `Odoo ${period} [${linkedCodes.slice(0, 5).join(', ')}${linkedCodes.length > 5 ? ', …' : ''}] Total: Rp ${Math.round(totalCoaIdr).toLocaleString('id-ID')}${pctOfRevNote}`;

      let autoComputed = null;
      if (obj.kpi_code === 'CORP-2026-001' && ytdRevenue > 0) {
        const target = configuredTarget > 0 ? configuredTarget : 130000000000;
        const { achievement_pct, status } = calculateAchievement({ polarity: 'Naik', target, actual: ytdRevenue, scoringRules });
        autoComputed = { target, actual: ytdRevenue, achievement_pct, status };
      } else if (obj.kpi_code === 'CORP-2026-002' && odooData.pnlMargins.net_profit_margin !== undefined) {
        const target = configuredTarget > 0 ? configuredTarget : 15;
        const actual = Number(odooData.pnlMargins.net_profit_margin);
        const { achievement_pct, status } = calculateAchievement({ polarity: 'Naik', target, actual, scoringRules });
        autoComputed = { target, actual, achievement_pct, status };
      } else if (obj.kpi_code === 'CORP-2026-003' && totalAssets > 0) {
        const target = configuredTarget > 0 ? configuredTarget : 15;
        const actual = Math.round(((netProfit * 12) / totalAssets) * 10000) / 100;
        const { achievement_pct, status } = calculateAchievement({ polarity: 'Naik', target, actual, scoringRules });
        autoComputed = { target, actual, achievement_pct, status };
      } else if (obj.kpi_code === 'SC-SM-2026-002' && revenue > 0) {
        const freight = (odooData.coaByCode.get('42100002')?.amount || 0) + (odooData.coaByCode.get('42100006')?.amount || 0);
        const pctOfRev = Math.round((freight / revenue) * 10000) / 100;
        const target = configuredTarget > 0 ? configuredTarget : 0.5;
        const { achievement_pct, status } = calculateAchievement({ polarity: 'Turun', target, actual: pctOfRev, scoringRules });
        autoComputed = { target, actual: pctOfRev, achievement_pct, status };
      } else if (obj.kpi_code === 'PROD-SM-2026-004') {
        const hpp = Number(odooData.coaByCode.get('51000001')?.amount || 0);
        const explicitRejectSum = linkedCodes
          .filter((c) => String(c) !== '51000001')
          .reduce((acc, c) => acc + Number(odooData.coaByCode.get(String(c))?.amount || 0), 0);
        if (hpp > 0 && explicitRejectSum > 0) {
          const rejectPct = Math.round((explicitRejectSum / hpp) * 10000) / 100;
          const target = configuredTarget > 0 ? configuredTarget : 2;
          const { achievement_pct, status } = calculateAchievement({ polarity: obj.polarity || 'Turun', target, actual: rejectPct, scoringRules });
          autoComputed = { target, actual: rejectPct, achievement_pct, status };
        }
      } else if (
        ['IDR', 'RP'].includes(String(obj.unit || '').trim().toUpperCase())
        && configuredTarget > 0
        && totalCoaIdr > 0
      ) {
        const { achievement_pct, status } = calculateAchievement({
          polarity: obj.polarity || 'Naik',
          target: configuredTarget,
          actual: totalCoaIdr,
          scoringRules,
        });
        autoComputed = { target: configuredTarget, actual: totalCoaIdr, achievement_pct, status };
      } else if (
        String(obj.unit || '').trim() === '%'
        && /%\s*vs\s*revenue|\/\s*revenue/i.test(String(obj.formula_text || ''))
        && revenue > 0
        && nonRevenueCoaIdr > 0
        && configuredTarget > 0
      ) {
        const ratioPct = Math.round((nonRevenueCoaIdr / revenue) * 10000) / 100;
        const { achievement_pct, status } = calculateAchievement({
          polarity: obj.polarity || 'Turun',
          target: configuredTarget,
          actual: ratioPct,
          scoringRules,
        });
        autoComputed = { target: configuredTarget, actual: ratioPct, achievement_pct, status };
      }

      if (autoComputed) {
        await conn.query(
          `INSERT INTO hris_objective_realizations
             (objective_id, period, target, actual, achievement_pct, status, data_source, evidence_url, notes, approval_status, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, 'ODOO_AUTO', ?, ?, 'SUBMITTED', 'odoo-auto')
           ON DUPLICATE KEY UPDATE
             target = VALUES(target),
             actual = VALUES(actual),
             achievement_pct = VALUES(achievement_pct),
             status = VALUES(status),
             data_source = 'ODOO_AUTO',
             notes = VALUES(notes),
             updated_by = 'odoo-auto'`,
          [
            obj.id,
            period,
            autoComputed.target,
            autoComputed.actual,
            autoComputed.achievement_pct,
            autoComputed.status,
            obj.record_note || 'Odoo 18.0+e',
            coaNote,
          ],
        );
        updatedCount += 1;
      } else if (existingReal && (!existingReal.notes || String(existingReal.notes).startsWith('Odoo '))) {
        await conn.query(
          `UPDATE hris_objective_realizations
           SET notes = ?
           WHERE objective_id = ? AND period = ?`,
          [coaNote, obj.id, period],
        );
      }
    }

    await conn.commit();
    return { period, auto_scored_count: updatedCount, odoo_accounts_loaded: odooData.coaByCode.size };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
