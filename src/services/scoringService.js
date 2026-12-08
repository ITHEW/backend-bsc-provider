/**
 * Menghitung achievement_pct (0..100) dan status berdasarkan aturan P-17 s.d. P-22.
 */
export function evaluateTieredScore(actual, scoringRules) {
  if (!Array.isArray(scoringRules) || scoringRules.length === 0) return null;
  const a = Number(actual);
  if (!Number.isFinite(a)) return null;

  for (const rule of scoringRules) {
    const score = Number(rule?.score ?? 0);
    if (rule?.min !== undefined && rule?.max !== undefined) {
      if (a >= Number(rule.min) && a <= Number(rule.max)) return score;
    } else if (rule?.op === '<=' && a <= Number(rule.value)) {
      return score;
    } else if (rule?.op === '>=' && a >= Number(rule.value)) {
      return score;
    } else if (rule?.op === '<' && a < Number(rule.value)) {
      return score;
    } else if (rule?.op === '>' && a > Number(rule.value)) {
      return score;
    } else if (rule?.op === '==' && a === Number(rule.value)) {
      return score;
    }
  }
  return null;
}

export function calculateAchievement({
  polarity = 'Naik',
  target = 0,
  actual = 0,
  targetMin = null,
  targetMax = null,
  scoringRules = null,
}) {
  const t = Number(target || 0);
  const a = Number(actual || 0);
  const tieredScore = evaluateTieredScore(a, scoringRules);
  let ach = tieredScore !== null ? tieredScore : 0;

  if (tieredScore === null) {
    if (polarity === 'Turun') {
      if (t === 0 && a === 0) {
        ach = 100;
      } else if (a <= 0) {
        ach = 100;
      } else if (t <= 0) {
        ach = 0;
      } else {
        ach = Math.min(100, (t / a) * 100);
      }
    } else if (polarity === 'Rentang') {
      const min = Number(targetMin ?? t);
      const max = Number(targetMax ?? t);
      if (a >= min && a <= max) {
        ach = 100;
      } else if (a < min && min > 0) {
        ach = Math.max(0, (a / min) * 100);
      } else if (a > max && a > 0) {
        ach = Math.max(0, (max / a) * 100);
      } else {
        ach = 0;
      }
    } else {
      // Polaritas 'Naik'
      if (t === 0 && a === 0) {
        ach = 100;
      } else if (t <= 0) {
        ach = a > 0 ? 100 : 0;
      } else {
        ach = Math.min(100, Math.max(0, (a / t) * 100));
      }
    }
  }

  const rounded = Math.round(ach * 100) / 100;
  let status = 'Tercapai';
  if (rounded < 80) {
    status = 'Di Bawah Target';
  } else if (rounded < 100) {
    status = 'Waspada';
  }

  return { achievement_pct: rounded, status };
}

/**
 * Menghitung 19 rasio keuangan dari snapshot CoA (dalam IDR penuh) + metrik tenaga kerja HRIS.
 */
export function compute19RatiosFromSnapshots({ coaMap, workforce, annualizeFactor = 12 }) {
  const sales = Number(coaMap['4101'] ?? 0); // Pendapatan Penjualan Bersih
  const hpp = Number(coaMap['5101'] ?? 0); // HPP
  const opex = Number(coaMap['6101'] ?? 0); // Beban Operasional
  const depreciation = Number(coaMap['6102'] ?? 0); // Penyusutan (Odoo summary.depreciation)
  const otherIncome = Number(coaMap['8110'] ?? 0); // Pendapatan Lain-lain (Odoo summary.other_income)
  const kas = Number(coaMap['1101'] ?? 0); // Kas & Setara Kas
  const piutang = Number(coaMap['1102'] ?? 0); // Piutang Usaha
  const persediaan = Number(coaMap['1103'] ?? 0); // Persediaan
  const asetTetap = Number(coaMap['1201'] ?? 0); // Aset Tetap
  const hutangLancar = Number(coaMap['2101'] ?? 0); // Hutang Usaha / Kewajiban Lancar
  const hutangPanjang = Number(coaMap['2201'] ?? 0); // Kewajiban Jangka Panjang
  const ekuitas = Number(coaMap['3101'] ?? 0); // Modal & Laba Ditahan

  const asetLancar = kas + piutang + persediaan;
  const totalAset = asetLancar + asetTetap;
  const totalLiabilitas = hutangLancar + hutangPanjang;
  const grossProfit = sales - hpp;
  const operatingProfit = grossProfit - opex - depreciation;
  const netProfit = operatingProfit + otherIncome;

  // Proyeksi tahunan arus P&L agar sebanding dengan saldo Neraca & benchmark 12 bulan / 365 hari
  const factor = Number(annualizeFactor) > 0 ? Number(annualizeFactor) : 12;
  const annualSales = sales * factor;
  const annualHpp = hpp * factor;
  const annualOperatingProfit = operatingProfit * factor;
  const annualNetProfit = netProfit * factor;

  const fte = Number(workforce?.fte_count ?? 0);
  const workHours = Number(workforce?.effective_work_hours ?? 0);
  const payroll = Number(workforce?.payroll_expense_idr ?? 0);

  const safeDiv = (num, den, mult = 1) => {
    if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return 0;
    return Math.round(((num / den) * mult) * 100) / 100;
  };

  return {
    // 1. Profitabilitas
    GPM: { actual: safeDiv(grossProfit, sales, 100), numerator: grossProfit, denominator: sales },
    NPM: { actual: safeDiv(netProfit, sales, 100), numerator: netProfit, denominator: sales },
    ROA: { actual: safeDiv(annualNetProfit, totalAset, 100), numerator: annualNetProfit, denominator: totalAset },
    ROE: { actual: safeDiv(annualNetProfit, ekuitas, 100), numerator: annualNetProfit, denominator: ekuitas },

    // 2. Aktivitas
    ITO: { actual: safeDiv(annualHpp, persediaan, 1), numerator: annualHpp, denominator: persediaan },
    ATO: { actual: safeDiv(annualSales, totalAset, 1), numerator: annualSales, denominator: totalAset },
    ARTO: { actual: safeDiv(annualSales, piutang, 1), numerator: annualSales, denominator: piutang },
    DIO: { actual: safeDiv(persediaan, annualHpp, 365), numerator: persediaan, denominator: annualHpp },
    DSO: { actual: safeDiv(piutang, annualSales, 365), numerator: piutang, denominator: annualSales },
    DPO: { actual: safeDiv(hutangLancar, annualHpp, 365), numerator: hutangLancar, denominator: annualHpp },

    // 3. Produktivitas (dalam Juta IDR untuk per FTE/Jam, kali untuk Labor Cost, % untuk CPR annualized)
    PROD_EMP: { actual: safeDiv(sales / 1_000_000, fte, 1), numerator: sales, denominator: fte },
    PROD_HR: { actual: safeDiv(sales / 1_000_000, workHours, 1), numerator: sales, denominator: workHours },
    PROD_LABOR_COST: { actual: safeDiv(sales, payroll, 1), numerator: sales, denominator: payroll },
    CPR: { actual: safeDiv(annualOperatingProfit, asetTetap + (asetLancar - hutangLancar), 100), numerator: annualOperatingProfit, denominator: asetTetap + (asetLancar - hutangLancar) },

    // 4. Likuiditas (%)
    CR: { actual: safeDiv(asetLancar, hutangLancar, 100), numerator: asetLancar, denominator: hutangLancar },
    CASH_R: { actual: safeDiv(kas, hutangLancar, 100), numerator: kas, denominator: hutangLancar },
    QR: { actual: safeDiv(asetLancar - persediaan, hutangLancar, 100), numerator: asetLancar - persediaan, denominator: hutangLancar },

    // 5. Solvabilitas (x)
    DER: { actual: safeDiv(totalLiabilitas, ekuitas, 1), numerator: totalLiabilitas, denominator: ekuitas },
    DAR: { actual: safeDiv(totalLiabilitas, totalAset, 1), numerator: totalLiabilitas, denominator: totalAset },
  };
}
