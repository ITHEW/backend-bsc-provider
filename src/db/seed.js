import { fileURLToPath } from 'node:url';
import pool from './pool.js';
import { runMigrations } from './migrate.js';
import { syncOdooAndRecalculate } from '../services/odooSyncService.js';
import { calculateAchievement } from '../services/scoringService.js';

const __filename = fileURLToPath(import.meta.url);

export async function runSeed() {
  await runMigrations();

  // 10 departemen kanonik aktif HEW + CORP & kode legacy non-aktif (untuk integritas FK data historis)
  const departments = [
    ['F&A', 'FINANCE, ACCOUNTING, & TAX', 'FINANCIAL', 15.0, 1],
    ['MR', 'MANAGEMENT REPRESENTATIVE', 'INTERNAL_PROCESS', 10.0, 1],
    ['BOD', 'BOARD OF DIRECTORS', 'FINANCIAL', 15.0, 1],
    ['HX', 'HUMAN EXPERIENCE', 'LEARNING_GROWTH', 10.0, 1],
    ['GA', 'GENERAL AFFAIR', 'INTERNAL_PROCESS', 10.0, 1],
    ['QR&D', 'QUALITY RESEARCH & DEVELOPMENT', 'INTERNAL_PROCESS', 10.0, 1],
    ['SC', 'SUPPLY CHAIN', 'INTERNAL_PROCESS', 10.0, 1],
    ['PROC', 'PROCUREMENT', 'INTERNAL_PROCESS', 5.0, 1],
    ['PROD', 'PRODUKSI', 'INTERNAL_PROCESS', 10.0, 1],
    ['ENG', 'ENGINEERING', 'INTERNAL_PROCESS', 5.0, 1],
    ['CORP', 'CORPORATE / PERUSAHAAN', 'FINANCIAL', 0.0, 0],
    ['FAT', 'Finance, Accounting & Tax (Legacy)', 'FINANCIAL', 0.0, 0],
    ['HC', 'Human Capital (Legacy)', 'LEARNING_GROWTH', 0.0, 0],
    ['OPS', 'Operations Manager (Legacy)', 'INTERNAL_PROCESS', 0.0, 0],
    ['QLT', 'Quality Management (Legacy)', 'INTERNAL_PROCESS', 0.0, 0],
    ['RND', 'Research & Development (Legacy)', 'LEARNING_GROWTH', 0.0, 0],
    ['SCM', 'Supply Chain Management (Legacy)', 'INTERNAL_PROCESS', 0.0, 0],
  ];

  for (const [code, name, perspective, weight, isActive] of departments) {
    await pool.query(
      `INSERT INTO departments (dept_code, name, perspective_default, weight_pct, is_active)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         name = VALUES(name),
         perspective_default = VALUES(perspective_default),
         weight_pct = VALUES(weight_pct),
         is_active = VALUES(is_active)`,
      [code, name, perspective, weight, isActive],
    );
  }

  const ratioConfigs = [
    // Profitabilitas (30%)
    ['GPM', 'Gross Profit Margin', 'Profitabilitas', 30, 8, 'Naik', '%', 32.0, '((Penjualan - HPP) / Penjualan) × 100%', ['4101', '5101'], 'FAT-01'],
    ['NPM', 'Net Profit Margin', 'Profitabilitas', 30, 8, 'Naik', '%', 15.0, '(Laba Bersih / Penjualan) × 100%', ['4101', '5101', '6101'], 'FAT-02'],
    ['ROA', 'Return on Asset', 'Profitabilitas', 30, 7, 'Naik', '%', 12.0, '(Laba Bersih / Total Aset) × 100%', ['1101', '1201'], 'OPS-01'],
    ['ROE', 'Return on Equity', 'Profitabilitas', 30, 7, 'Naik', '%', 18.0, '(Laba Bersih / Total Ekuitas) × 100%', ['3101'], 'FAT-03'],
    // Aktivitas (25%)
    ['ITO', 'Inventory Turnover', 'Aktivitas', 25, 5, 'Naik', 'x', 6.0, 'HPP / Rata-rata Persediaan', ['5101', '1103'], 'SCM-01'],
    ['ATO', 'Asset Turnover', 'Aktivitas', 25, 4, 'Naik', 'x', 1.2, 'Penjualan / Total Aset', ['4101', '1201'], 'OPS-02'],
    ['ARTO', 'Accounts Receivable Turnover', 'Aktivitas', 25, 4, 'Naik', 'x', 8.0, 'Penjualan / Piutang Usaha', ['4101', '1102'], 'FAT-01'],
    ['DIO', 'Days Inventory Outstanding', 'Aktivitas', 25, 4, 'Turun', 'hari', 60.0, '(Persediaan / HPP) × 365', ['1103', '5101'], 'SCM-02'],
    ['DSO', 'Days Sales Outstanding', 'Aktivitas', 25, 4, 'Turun', 'hari', 45.0, '(Piutang Usaha / Penjualan) × 365', ['1102', '4101'], 'FAT-01'],
    ['DPO', 'Days Payable Outstanding', 'Aktivitas', 25, 4, 'Naik', 'hari', 30.0, '(Hutang Usaha / HPP) × 365', ['2101', '5101'], 'FAT-02'],
    // Produktivitas (20%)
    ['PROD_EMP', 'Produktivitas per Tenaga Kerja', 'Produktivitas', 20, 5, 'Naik', 'Rp Jt', 120.0, 'Total Omset / Jumlah Karyawan Aktif (FTE)', ['4101', 'HRIS-FTE'], 'HC-01'],
    ['PROD_HR', 'Produktivitas per Jam Kerja', 'Produktivitas', 20, 5, 'Naik', 'Rp Jt', 0.8, 'Total Omset / Total Jam Kerja Efektif', ['4101', 'HRIS-HRS'], 'OPS-03'],
    ['PROD_LABOR_COST', 'Produktivitas per Biaya Tenaga Kerja', 'Produktivitas', 20, 5, 'Naik', 'x', 4.5, 'Total Omset / Total Beban Gaji', ['4101', 'HRIS-PAY'], 'HC-01'],
    ['CPR', 'Produktivitas Capital (CPR)', 'Produktivitas', 20, 5, 'Naik', '%', 15.0, 'Laba Operasional / Modal Kerja & Aset Tetap × 100%', ['1201'], 'FAT-04'],
    // Likuiditas (15%)
    ['CR', 'Current Ratio', 'Likuiditas', 15, 5, 'Naik', '%', 200.0, '(Aset Lancar / Kewajiban Lancar) × 100%', ['1101', '1102', '1103', '2101'], 'FAT-01'],
    ['CASH_R', 'Cash Ratio', 'Likuiditas', 15, 5, 'Naik', '%', 50.0, '(Kas & Setara Kas / Kewajiban Lancar) × 100%', ['1101', '2101'], 'FAT-01'],
    ['QR', 'Quick Ratio (Acid Test)', 'Likuiditas', 15, 5, 'Naik', '%', 150.0, '((Aset Lancar - Persediaan) / Kewajiban Lancar) × 100%', ['1101', '1102', '2101'], 'FAT-01'],
    // Solvabilitas (10%)
    ['DER', 'Debt to Equity Ratio', 'Solvabilitas', 10, 5, 'Turun', 'x', 0.8, 'Total Liabilitas / Total Ekuitas', ['2101', '3101'], 'FAT-03'],
    ['DAR', 'Debt to Asset Ratio', 'Solvabilitas', 10, 5, 'Turun', 'x', 0.5, 'Total Liabilitas / Total Aset', ['2101', '1201'], 'FAT-03'],
  ];

  for (const r of ratioConfigs) {
    await pool.query(
      `INSERT INTO finance_ratio_configs
         (ratio_code, ratio_name, category, category_weight_pct, ratio_weight_pts, polarity, unit, default_target, formula_text, coa_refs_json, linked_kpi_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         ratio_name = VALUES(ratio_name),
         category = VALUES(category),
         category_weight_pct = VALUES(category_weight_pct),
         ratio_weight_pts = VALUES(ratio_weight_pts),
         polarity = VALUES(polarity),
         unit = VALUES(unit),
         default_target = VALUES(default_target),
         formula_text = VALUES(formula_text),
         coa_refs_json = VALUES(coa_refs_json),
         linked_kpi_code = VALUES(linked_kpi_code)`,
      [r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], JSON.stringify(r[9]), r[10]],
    );
  }

  // Seed period 2026-10 & 2026-08
  await pool.query(
    `INSERT INTO periods (period, year, month, status, revenue_target_idr, revenue_actual_idr, revenue_ytd_target_idr, revenue_ytd_actual_idr)
     VALUES
       ('2026-10', 2026, 10, 'OPEN', 7170000000, 6850000000, 71700000000, 65400000000),
       ('2026-08', 2026, 8, 'OPEN', 7170000000, 6919000000, 57360000000, 55350000000)
     ON DUPLICATE KEY UPDATE revenue_target_idr = VALUES(revenue_target_idr)`,
  );

  // Seed HRIS Workforce Metrics
  await pool.query(
    `INSERT INTO hris_workforce_metrics (period, fte_count, effective_work_hours, payroll_expense_idr, updated_by)
     VALUES
       ('2026-10', 58, 9280, 1450000000, 'seeder'),
       ('2026-08', 56, 8960, 1400000000, 'seeder')
     ON DUPLICATE KEY UPDATE fte_count = VALUES(fte_count)`,
  );

  // Seed sample CoA snapshot for 2026-10 & calculate approved ratios
  await syncOdooAndRecalculate({
    period: '2026-10',
    approve: true,
    approvedBy: 'seeder',
    manualCoa: [
      { coa_code: '1101', coa_name: 'Kas & Bank Utama', coa_group: 'Aktiva Lancar', amount_idr: 6394570000 },
      { coa_code: '1102', coa_name: 'Piutang Usaha', coa_group: 'Aktiva Lancar', amount_idr: 5072600000 },
      { coa_code: '1103', coa_name: 'Persediaan Bahan Baku & Jadi', coa_group: 'Aktiva Lancar', amount_idr: 7349470000 },
      { coa_code: '1201', coa_name: 'Aset Tetap Pabrik & Mesin', coa_group: 'Aktiva Tidak Lancar', amount_idr: 8765690000 },
      { coa_code: '2101', coa_name: 'Utang Usaha & Kewajiban Lancar', coa_group: 'Kewajiban Lancar', amount_idr: 5492510000 },
      { coa_code: '2201', coa_name: 'Kewajiban Jangka Panjang', coa_group: 'Kewajiban Tidak Lancar', amount_idr: 1500000000 },
      { coa_code: '3101', coa_name: 'Modal Saham & Laba Ditahan', coa_group: 'Ekuitas', amount_idr: 20589820000 },
      { coa_code: '4101', coa_name: 'Penjualan Produk Herbal & Farmasi', coa_group: 'Pendapatan Operasional', amount_idr: 6850000000 },
      { coa_code: '5101', coa_name: 'Harga Pokok Penjualan (HPP)', coa_group: 'Beban Pokok', amount_idr: 4450000000 },
      { coa_code: '6101', coa_name: 'Beban Operasional & Distribusi', coa_group: 'Beban Usaha', amount_idr: 1250000000 },
    ],
  });

  // Seed HRIS Objectives across 9 departments
  const objectives = [
    ['FAT', 'FAT-01', 'Rasio Penagihan Invoice (Collection Ratio)', 'FINANCIAL', 'Likuiditas', 'TRANSISI COA', 'Naik', '%', 40, 0.5, 0, 98, 92.5],
    ['FAT', 'FAT-02', 'Rasio Pembayaran Tepat Termin (Vendor)', 'FINANCIAL', 'Profitabilitas', 'TRANSISI COA', 'Naik', '%', 35, 0.7, 0, 95, 95],
    ['FAT', 'FAT-03', 'Kepatuhan Pelaporan Pajak & Audit Keuangan', 'FINANCIAL', 'Solvabilitas', 'TRANSISI COA', 'Naik', '%', 25, 0.0, 1, 100, 100],
    ['GA', 'GA-01', 'Kepatuhan Perizinan Legal & BPOM/Halal', 'INTERNAL_PROCESS', 'Profitabilitas', 'LEGAL COMPLIANCE', 'Naik', '%', 50, 0.0, 1, 100, 100],
    ['GA', 'GA-02', 'Ketersediaan Fasilitas & Utilitas Gedung Pabrik', 'INTERNAL_PROCESS', 'Aktivitas', 'OPEX FASILITAS', 'Naik', '%', 50, 0.3, 0, 95, 96],
    ['HC', 'HC-01', 'Rasio Biaya Tenaga Kerja terhadap Omset', 'LEARNING_GROWTH', 'Produktivitas', 'HRIS PAYROLL', 'Turun', '%', 40, 0.7, 0, 22, 21.1],
    ['HC', 'HC-02', 'Pemenuhan Jam Pelatihan Kompetensi CPOTB', 'LEARNING_GROWTH', 'Produktivitas', 'HRIS TRAINING', 'Naik', '%', 35, 0.5, 0, 90, 92],
    ['HC', 'HC-03', 'Tingkat Kehadiran & Disiplin Karyawan', 'LEARNING_GROWTH', 'Profitabilitas', 'HRIS PRESENSI', 'Naik', '%', 25, 0.3, 0, 97, 94.5],
    ['OPS', 'OPS-01', 'Pemenuhan Service Level Order Pelanggan', 'INTERNAL_PROCESS', 'Profitabilitas', 'FAKTUR PENJUALAN', 'Naik', '%', 40, 0.5, 0, 95, 91],
    ['OPS', 'OPS-02', 'Kontribusi Biaya Operasional terhadap Omset', 'INTERNAL_PROCESS', 'Profitabilitas', 'TRANSISI COA', 'Turun', '%', 35, 0.3, 0, 20, 18.2],
    ['OPS', 'OPS-03', 'Cycle Inventory Turnover Operasional', 'INTERNAL_PROCESS', 'Aktivitas', 'ODOO STOK', 'Naik', 'Kali', 25, 0.5, 0, 6, 5.8],
    ['PROC', 'PRC-01', 'Efisiensi Harga Pembelian Bahan Baku Herbal', 'INTERNAL_PROCESS', 'Profitabilitas', 'PURCHASING PO', 'Naik', '%', 50, 0.3, 0, 5, 5.2],
    ['PROC', 'PRC-02', 'On-Time Delivery Pemasok Utama', 'INTERNAL_PROCESS', 'Produktivitas', 'VENDOR OTD', 'Naik', '%', 50, 0.4, 0, 95, 95],
    ['ENG', 'PRD-01', 'Overall Equipment Effectiveness (OEE) Mesin', 'INTERNAL_PROCESS', 'Produktivitas', 'LOG PRODUKSI', 'Naik', '%', 50, 0.5, 0, 85, 86],
    ['ENG', 'PRD-02', 'Yield Produksi Batch Obat & Ekstrak', 'INTERNAL_PROCESS', 'Profitabilitas', 'HPP BATCH', 'Naik', '%', 50, 0.5, 0, 98, 97.5],
    ['QLT', 'QLT-01', 'Zero Batch Recall & Kepatuhan CPOTB', 'INTERNAL_PROCESS', 'Profitabilitas', 'QA BATCH', 'Naik', '%', 50, 0.0, 1, 100, 100],
    ['QLT', 'QLT-04', 'Penurunan Tingkat Reject / Defect Rate Produk', 'INTERNAL_PROCESS', 'Produktivitas', 'QA DEFECT', 'Turun', '%', 50, 0.3, 0, 1.0, 1.3],
    ['RND', 'RND-01', 'Realisasi Launching Produk Baru Herbal', 'LEARNING_GROWTH', 'Profitabilitas', 'SKU PIPELINE', 'Naik', 'SKU', 60, 0.8, 0, 4, 4],
    ['RND', 'RND-02', 'Ketepatan Waktu Uji Stabilitas Formulasi', 'LEARNING_GROWTH', 'Profitabilitas', 'LAB RND', 'Naik', '%', 40, 0.4, 0, 95, 95],
    ['SCM', 'SCM-01', 'Perputaran Stok Bahan Baku & Obat Jadi', 'INTERNAL_PROCESS', 'Aktivitas', 'ODOO WAREHOUSE', 'Naik', 'Kali', 50, 0.5, 0, 6.0, 5.5],
    ['SCM', 'SCM-02', 'Akurasi Stock Opname Gudang Pusat', 'INTERNAL_PROCESS', 'Likuiditas', 'STOCK OPNAME', 'Naik', '%', 50, 0.2, 0, 99, 99.2],
  ];

  for (const o of objectives) {
    await pool.query(
      `INSERT INTO hris_objectives
         (dept_code, kpi_code, kpi_name, perspective, driver_ratio_category, coa_bridge_note, polarity, unit, weight_pct, elasticity, is_locked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         dept_code = VALUES(dept_code),
         kpi_name = VALUES(kpi_name),
         perspective = VALUES(perspective),
         driver_ratio_category = VALUES(driver_ratio_category),
         coa_bridge_note = VALUES(coa_bridge_note),
         polarity = VALUES(polarity),
         unit = VALUES(unit),
         weight_pct = VALUES(weight_pct),
         elasticity = VALUES(elasticity),
         is_locked = VALUES(is_locked)`,
      [o[0], o[1], o[2], o[3], o[4], o[5], o[6], o[7], o[8], o[9], o[10]],
    );

    const [[objRow]] = await pool.query('SELECT id FROM hris_objectives WHERE kpi_code = ?', [o[1]]);
    const { achievement_pct, status } = calculateAchievement({
      polarity: o[6],
      target: o[11],
      actual: o[12],
    });

    await pool.query(
      `INSERT INTO hris_objective_realizations
         (objective_id, period, target, actual, achievement_pct, status, data_source, approval_status, approved_by, approved_at)
       VALUES (?, '2026-10', ?, ?, ?, ?, 'HRIS', 'APPROVED', 'seeder', NOW())
       ON DUPLICATE KEY UPDATE
         target = VALUES(target),
         actual = VALUES(actual),
         achievement_pct = VALUES(achievement_pct),
         status = VALUES(status),
         approval_status = 'APPROVED'`,
      [objRow.id, o[11], o[12], achievement_pct, status],
    );
  }

  // Seed Action Plans for off-target KPIs
  const [[fat01]] = await pool.query('SELECT id FROM hris_objectives WHERE kpi_code = "FAT-01" LIMIT 1');
  const [[qlt04]] = await pool.query('SELECT id FROM hris_objectives WHERE kpi_code = "QLT-04" LIMIT 1');
  const [[ops01]] = await pool.query('SELECT id FROM hris_objectives WHERE kpi_code = "OPS-01" LIMIT 1');

  const actionPlans = [
    [fat01?.id || null, '2026-10', 'Rekonsiliasi & Penagihan Intensif Piutang Distributor >30 Hari', 'FAT', 75, 'On Progress'],
    [qlt04?.id || null, '2026-10', 'Kalibrasi Ulang Mesin Blister Line 2 & Audit Bahan Kemas', 'QLT', 60, 'On Progress'],
    [ops01?.id || null, '2026-10', 'Penjadwalan Ulang Shift Produksi Produk Herbal Utama', 'OPS', 85, 'On Progress'],
  ];

  for (const ap of actionPlans) {
    const [existingAp] = await pool.query(
      'SELECT id FROM hris_action_plans WHERE period = ? AND title = ? LIMIT 1',
      [ap[1], ap[2]],
    );
    if (!existingAp.length) {
      await pool.query(
        'INSERT INTO hris_action_plans (objective_id, period, title, owner_dept, progress_pct, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [ap[0], ap[1], ap[2], ap[3], ap[4], ap[5], 'seeder'],
      );
    }
  }
}

if (process.argv[1] === __filename) {
  runSeed()
    .then(async () => {
      console.log('Seed completed for hew_bsc_provider.');
      await pool.end();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('Seed failed:', err);
      await pool.end();
      process.exit(1);
    });
}
