export const ALLOWED_VALUE_FORMATS = new Set(['CURRENCY', 'NUMBER', 'PERCENT']);
export const ALLOWED_SOURCE_MODES = new Set(['MANUAL', 'AUTO_ODOO_REVENUE', 'AUTO_PO_REFERENCE']);
export const ALLOWED_SOURCE_TYPES = new Set(['MANUAL', 'COPIED_PREV_MONTH', 'ODOO_REVENUE', 'ODOO_PO_REF']);

export function isValidPeriod(period) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(period || '').trim());
}

export function currentPeriodString(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function shiftPeriod(period, offsetMonths = 0) {
  if (!isValidPeriod(period)) return null;
  const [y, m] = String(period).split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1 + Number(offsetMonths || 0), 1));
  const ny = date.getUTCFullYear();
  const nm = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${ny}-${nm}`;
}

export function previousPeriod(period) {
  return shiftPeriod(period, -1);
}

export function periodDateRange(period) {
  if (!isValidPeriod(period)) return null;
  const [y, m] = String(period).split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    year: y,
    month: m,
    dateFrom: `${period}-01`,
    dateTo: `${period}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function listPeriodWindow(endPeriod, count = 6) {
  if (!isValidPeriod(endPeriod)) return [];
  const total = Math.max(1, Math.min(24, Number(count) || 6));
  const list = [];
  for (let i = total - 1; i >= 0; i -= 1) {
    list.push(shiftPeriod(endPeriod, -i));
  }
  return list;
}

export function normalizeParamCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

export function normalizeCategory(raw) {
  const cleaned = String(raw || 'UMUM')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return cleaned || 'UMUM';
}

export function normalizeSourceMode(raw) {
  const val = String(raw || 'MANUAL').trim().toUpperCase();
  return ALLOWED_SOURCE_MODES.has(val) ? val : 'MANUAL';
}

export function normalizeValueFormat(raw) {
  const val = String(raw || 'CURRENCY').trim().toUpperCase();
  return ALLOWED_VALUE_FORMATS.has(val) ? val : 'CURRENCY';
}

export function normalizeSourceType(raw) {
  const val = String(raw || 'MANUAL').trim().toUpperCase();
  return ALLOWED_SOURCE_TYPES.has(val) ? val : 'MANUAL';
}

export function parseKeywords(raw) {
  return String(raw || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function computeMoMDelta(currentValue, prevValue) {
  if (currentValue === null || currentValue === undefined || currentValue === '') {
    return { delta: null, pct: null, direction: 'none' };
  }
  if (prevValue === null || prevValue === undefined || prevValue === '') {
    return { delta: null, pct: null, direction: 'none' };
  }
  const cur = Number(currentValue);
  const prev = Number(prevValue);
  if (!Number.isFinite(cur) || !Number.isFinite(prev)) {
    return { delta: null, pct: null, direction: 'none' };
  }
  const delta = Number((cur - prev).toFixed(4));
  const pct = prev !== 0 ? Number((((cur - prev) / Math.abs(prev)) * 100).toFixed(2)) : null;
  const direction = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
  return { delta, pct, direction };
}

export function parseJsonSafe(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function pickFiniteNumber(obj, keys) {
  for (const key of keys) {
    const val = obj?.[key];
    if (val === null || val === undefined || val === '') continue;
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }
  return null;
}

export function extractPoLineEntries(po = {}, detail = null) {
  const payload = detail && typeof detail === 'object' ? detail : {};
  const inner = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  const odooOrder =
    inner.purchase_order && typeof inner.purchase_order === 'object' ? inner.purchase_order : null;
  const localPo =
    inner.local_po && typeof inner.local_po === 'object'
      ? inner.local_po
      : Array.isArray(inner.items)
        ? inner
        : null;

  const rawLines = Array.isArray(odooOrder?.order_lines) && odooOrder.order_lines.length
    ? odooOrder.order_lines
    : Array.isArray(po?.order_lines) && po.order_lines.length
      ? po.order_lines
      : Array.isArray(localPo?.items) && localPo.items.length
        ? localPo.items
        : Array.isArray(po?.items)
          ? po.items
          : [];

  const poNumber =
    odooOrder?.name || localPo?.nomor_po || po?.nomor_po || po?.name || `PO-${po?.id ?? ''}`;
  const poDateRaw =
    odooOrder?.date_order || localPo?.tanggal_po || po?.tanggal_po || po?.date_order || '';
  const poDate = String(poDateRaw).slice(0, 10);
  const vendor =
    odooOrder?.vendor?.name || localPo?.vendor || po?.vendor || 'Vendor tidak diketahui';
  const poState = String(
    odooOrder?.state || po?.odoo_state || po?.status_odoo || po?.status || '',
  )
    .trim()
    .toLowerCase();

  return rawLines
    .map((line) => {
      const productName = String(
        line?.product?.name ||
          line?.odoo_product_name ||
          line?.nama_barang ||
          line?.description ||
          '',
      ).trim();
      const description = String(line?.description || line?.nama_barang || '').trim();
      const qty = pickFiniteNumber(line, ['quantity', 'qty', 'product_qty', 'ordered_quantity']) ?? 0;
      const unitPrice = pickFiniteNumber(line, ['unit_price', 'price_unit', 'harga']) ?? 0;
      const uom = String(
        line?.uom?.name ||
          line?.product_uom?.name ||
          line?.odoo_uom_name ||
          line?.satuan ||
          'Unit',
      ).trim();
      return {
        po_id: po?.id ?? null,
        po_number: poNumber,
        po_date: poDate,
        po_state: poState,
        vendor,
        product_name: productName,
        description,
        quantity: qty,
        unit_price: unitPrice,
        uom,
      };
    })
    .filter((entry) => entry.unit_price > 0 && (entry.product_name || entry.description));
}

export function summarizePoMatches(entries = [], keywords = [], targetPeriod = '') {
  const kw = Array.isArray(keywords)
    ? keywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean)
    : parseKeywords(keywords);

  if (kw.length === 0) {
    return {
      matched_count: 0,
      latest_price: null,
      weighted_avg_price: null,
      min_price: null,
      max_price: null,
      primary_uom: null,
      in_target_period_count: 0,
      matches: [],
    };
  }

  const matched = entries
    .filter((item) => {
      if (!item || Number(item.unit_price) <= 0) return false;
      const state = String(item.po_state || '').toLowerCase();
      if (state === 'cancel' || state === 'cancelled') return false;
      const hay = `${item.product_name || ''} ${item.description || ''}`.toLowerCase();
      return kw.some((word) => hay.includes(word));
    })
    .sort((a, b) => String(b.po_date || '').localeCompare(String(a.po_date || '')));

  if (matched.length === 0) {
    return {
      matched_count: 0,
      latest_price: null,
      weighted_avg_price: null,
      min_price: null,
      max_price: null,
      primary_uom: null,
      in_target_period_count: 0,
      matches: [],
    };
  }

  const inPeriod = targetPeriod
    ? matched.filter((m) => String(m.po_date || '').startsWith(targetPeriod))
    : [];
  const poolForAvg = inPeriod.length > 0 ? inPeriod : matched.slice(0, 5);

  let weightedNum = 0;
  let weightedDen = 0;
  let minPrice = Infinity;
  let maxPrice = -Infinity;

  for (const m of poolForAvg) {
    const price = Number(m.unit_price);
    const qty = Number(m.quantity) > 0 ? Number(m.quantity) : 1;
    weightedNum += price * qty;
    weightedDen += qty;
    if (price < minPrice) minPrice = price;
    if (price > maxPrice) maxPrice = price;
  }

  const latest = matched[0];
  const weightedAvg = weightedDen > 0 ? Number((weightedNum / weightedDen).toFixed(2)) : latest.unit_price;

  return {
    matched_count: matched.length,
    in_target_period_count: inPeriod.length,
    latest_price: Number(Number(latest.unit_price).toFixed(2)),
    latest_po_number: latest.po_number,
    latest_po_date: latest.po_date,
    latest_vendor: latest.vendor,
    primary_uom: latest.uom,
    weighted_avg_price: weightedAvg,
    min_price: Number.isFinite(minPrice) ? Number(minPrice.toFixed(2)) : null,
    max_price: Number.isFinite(maxPrice) ? Number(maxPrice.toFixed(2)) : null,
    matches: matched.slice(0, 8),
  };
}
