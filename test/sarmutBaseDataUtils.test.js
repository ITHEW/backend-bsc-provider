import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeMoMDelta,
  extractPoLineEntries,
  isValidPeriod,
  listPeriodWindow,
  normalizeCategory,
  normalizeParamCode,
  parseKeywords,
  periodDateRange,
  previousPeriod,
  shiftPeriod,
  summarizePoMatches,
} from '../src/services/sarmutBaseDataUtils.js';
import { canManageFinanceData } from '../src/services/accessScopeService.js';

test('period helpers compute previous, shifted, range, and window accurately', () => {
  assert.equal(isValidPeriod('2026-11'), true);
  assert.equal(isValidPeriod('2026-13'), false);
  assert.equal(isValidPeriod('26-11'), false);

  assert.equal(previousPeriod('2026-01'), '2025-12');
  assert.equal(previousPeriod('2026-11'), '2026-10');
  assert.equal(shiftPeriod('2026-03', -4), '2025-11');

  assert.deepEqual(periodDateRange('2026-02'), {
    year: 2026,
    month: 2,
    dateFrom: '2026-02-01',
    dateTo: '2026-02-28',
  });

  assert.deepEqual(listPeriodWindow('2026-03', 4), [
    '2025-12',
    '2026-01',
    '2026-02',
    '2026-03',
  ]);
});

test('normalization and MoM delta computation work reliably', () => {
  assert.equal(normalizeParamCode('Harga Chemical - Nitric!'), 'HARGA_CHEMICAL_NITRIC');
  assert.equal(normalizeCategory('Energi & Utilitas'), 'ENERGI_UTILITAS');
  assert.deepEqual(parseKeywords('nitric, asam nitrat ; HNO3'), ['nitric', 'asam nitrat', 'hno3']);

  assert.deepEqual(computeMoMDelta(16500, 15000), {
    delta: 1500,
    pct: 10,
    direction: 'up',
  });
  assert.deepEqual(computeMoMDelta(13500, 15000), {
    delta: -1500,
    pct: -10,
    direction: 'down',
  });
  assert.deepEqual(computeMoMDelta(15000, 15000), {
    delta: 0,
    pct: 0,
    direction: 'flat',
  });
  assert.deepEqual(computeMoMDelta(15000, null), {
    delta: null,
    pct: null,
    direction: 'none',
  });
});

test('extractPoLineEntries and summarizePoMatches filter cancelled POs and compute weighted average', () => {
  const po1 = {
    id: 101,
    nomor_po: 'PO/2026/10/001',
    tanggal_po: '2026-10-12',
    vendor: 'PT Kimia Nusantara',
    odoo_state: 'purchase',
  };
  const detail1 = {
    data: {
      purchase_order: {
        name: 'PO/2026/10/001',
        date_order: '2026-10-12 09:00:00',
        state: 'purchase',
        vendor: { name: 'PT Kimia Nusantara' },
        order_lines: [
          {
            product: { name: 'Nitric Acid 68% Food Grade' },
            quantity: 100,
            unit_price: 15000,
            uom: { name: 'kg' },
          },
          {
            product: { name: 'Citric Acid Monohydrate' },
            quantity: 50,
            unit_price: 22000,
            uom: { name: 'kg' },
          },
        ],
      },
    },
  };

  const po2 = {
    id: 102,
    nomor_po: 'PO/2026/10/018',
    tanggal_po: '2026-10-25',
    vendor: 'PT Kimia Prima',
    odoo_state: 'purchase',
    items: [
      { nama_barang: 'Asam Nitrat CIP', qty: 300, harga: 17000, satuan: 'kg' },
    ],
  };

  const poCancelled = {
    id: 103,
    nomor_po: 'PO/2026/10/020',
    tanggal_po: '2026-10-28',
    vendor: 'PT Batal',
    odoo_state: 'cancel',
    items: [
      { nama_barang: 'Nitric Acid', qty: 500, harga: 99000, satuan: 'kg' },
    ],
  };

  const allEntries = [
    ...extractPoLineEntries(po1, detail1),
    ...extractPoLineEntries(po2, null),
    ...extractPoLineEntries(poCancelled, null),
  ];

  const summary = summarizePoMatches(allEntries, ['nitric', 'asam nitrat'], '2026-10');
  assert.equal(summary.matched_count, 2);
  assert.equal(summary.in_target_period_count, 2);
  assert.equal(summary.latest_price, 17000);
  assert.equal(summary.latest_po_number, 'PO/2026/10/018');
  // Weighted avg = (100*15000 + 300*17000) / 400 = 16500
  assert.equal(summary.weighted_avg_price, 16500);
  assert.equal(summary.primary_uom, 'kg');
});

test('canManageFinanceData permits F&A, FAT, and full-access admins only', () => {
  assert.equal(canManageFinanceData({ canAccessAll: true, deptCode: null }), true);
  assert.equal(canManageFinanceData({ canAccessAll: false, deptCode: 'F&A' }), true);
  assert.equal(canManageFinanceData({ canAccessAll: false, deptCode: 'FAT' }), true);
  assert.equal(canManageFinanceData({ canAccessAll: false, deptCode: 'PROD' }), false);
  assert.equal(canManageFinanceData({ canAccessAll: false, deptCode: 'ENG' }), false);
  assert.equal(canManageFinanceData(null), false);
});
