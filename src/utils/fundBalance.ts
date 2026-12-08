import {
  CashTransaction,
  Expense,
  MarriageAid,
  MarriageAidDisbursement,
  PaymentRecord,
} from '../types';
import {
  fromHalalas,
  isEffectivePayment,
  toHalalas,
} from './formatters';

export interface UnifiedFundBalanceInput {
  payments: PaymentRecord[];
  expenses: Expense[];
  cashTransactions: CashTransaction[];
  marriageAids?: MarriageAid[];
  marriageAidDisbursements?: MarriageAidDisbursement[];
  selectedYear?: number;
  /** Documented opening balance in halalas (strictly 0 unless client-verified document exists). */
  openingBalanceHalalas?: number;
}

export interface UnifiedFundBalanceResult {
  openingBalanceHalalas: number;
  openingBalance: number;

  // Canonical cumulative actual totals across entire fund history
  totalPaymentsHalalas: number;
  totalPayments: number;
  totalActiveExpensesHalalas: number;
  totalActiveExpenses: number;
  totalMarriageAidDisbursedHalalas: number;
  totalMarriageAidDisbursed: number;
  otherCashNetHalalas: number;
  otherCashNet: number;

  totalActualIncomeHalalas: number;
  totalActualIncome: number;
  totalActualExpenseHalalas: number;
  totalActualExpense: number;

  currentBalanceHalalas: number;
  currentBalance: number;

  // Pure Cash Ledger (cash_transactions excluding isolated Qitta) metrics
  cashLedgerTotalIncomeHalalas: number;
  cashLedgerTotalIncome: number;
  cashLedgerTotalExpenseHalalas: number;
  cashLedgerTotalExpense: number;
  cashLedgerBalanceHalalas: number;
  cashLedgerBalance: number;
  cashLedgerSubscriptionNetHalalas: number;
  cashLedgerGeneralExpenseOutflowHalalas: number;
  cashLedgerMarriageAidOutflowHalalas: number;
  cashLedgerQittaExcludedCount: number;
  cashLedgerSynced: boolean;
  unmigratedGapHalalas: number;
  unmigratedGap: number;

  // Independent selected-year metrics (never alters cumulative currentBalance)
  selectedYear?: number;
  selectedYearIncomeHalalas: number;
  selectedYearIncome: number;
  selectedYearExpensesHalalas: number;
  selectedYearExpenses: number;
  selectedYearMarriageAidDisbursedHalalas: number;
  selectedYearMarriageAidDisbursed: number;
  selectedYearNetFlowHalalas: number;
  selectedYearNetFlow: number;
}

export function isExpenseReversed(
  expense: Pick<Expense, 'isReversed' | 'status'>
): boolean {
  return Boolean(expense.isReversed) || expense.status === 'معكوس';
}

export function isActiveExpense(
  expense: Pick<Expense, 'isReversed' | 'status'>
): boolean {
  return !isExpenseReversed(expense);
}

export function getCashTransactionHalalas(tx: CashTransaction): number {
  if (typeof tx.amountHalalas === 'number' && Number.isFinite(tx.amountHalalas)) {
    return Math.round(tx.amountHalalas);
  }
  return toHalalas(tx.amount);
}

export function extractTimestampMs(createdAt: unknown, fallbackDate?: string): number {
  if (!createdAt) {
    return fallbackDate ? Date.parse(`${fallbackDate}T00:00:00.000Z`) || 0 : 0;
  }
  if (typeof createdAt === 'string') {
    const ms = Date.parse(createdAt);
    return Number.isFinite(ms) ? ms : 0;
  }
  if (createdAt instanceof Date) {
    return createdAt.getTime();
  }
  if (typeof (createdAt as { toDate?: () => Date }).toDate === 'function') {
    return (createdAt as { toDate: () => Date }).toDate().getTime();
  }
  if (typeof (createdAt as { seconds?: number }).seconds === 'number') {
    return (createdAt as { seconds: number }).seconds * 1000;
  }
  return 0;
}

export function formatCashCreatedAtLabel(createdAt: unknown): string {
  if (!createdAt) return '—';
  let dt: Date | null = null;
  if (typeof createdAt === 'string') {
    const parsed = new Date(createdAt);
    if (!Number.isNaN(parsed.getTime())) dt = parsed;
  } else if (createdAt instanceof Date) {
    dt = createdAt;
  } else if (typeof (createdAt as { toDate?: () => Date }).toDate === 'function') {
    dt = (createdAt as { toDate: () => Date }).toDate();
  } else if (typeof (createdAt as { seconds?: number }).seconds === 'number') {
    dt = new Date((createdAt as { seconds: number }).seconds * 1000);
  }
  if (!dt || Number.isNaN(dt.getTime())) return '—';
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

/**
 * Computes actual marriage aid disbursed halalas for a given set of vouchers / legacy aids / cash fallback.
 * - Counts ONLY actual disbursed amounts (active vouchers + legacy aids without vouchers).
 * - Excludes approved-but-undisbursed, pending review, rejected, cancelled, and reversed vouchers.
 */
function computeActualMarriageAidDisbursedHalalas(params: {
  marriageAids?: MarriageAid[];
  marriageAidDisbursements?: MarriageAidDisbursement[];
  cashLedgerMarriageAidOutflowHalalas: number;
  selectedYear?: number;
}): number {
  const {
    marriageAids,
    marriageAidDisbursements,
    cashLedgerMarriageAidOutflowHalalas,
    selectedYear,
  } = params;

  const hasDisbursementRecords = Array.isArray(marriageAidDisbursements);
  const hasAidRecords = Array.isArray(marriageAids);

  // If neither marriage aid collection was provided, fall back to cash_transactions marriage_aid outflow
  if (!hasDisbursementRecords && !hasAidRecords) {
    return Math.max(0, cashLedgerMarriageAidOutflowHalalas);
  }

  const vouchers = marriageAidDisbursements ?? [];
  const aids = marriageAids ?? [];

  const activeVoucherHalalas = vouchers
    .filter((d) => {
      if (d.entryType !== 'disbursement' || d.isReversed) return false;
      if (selectedYear !== undefined) {
        const yr = Number((d.disbursementDate || '').slice(0, 4));
        return yr === selectedYear;
      }
      return true;
    })
    .reduce((sum, d) => sum + (d.amountHalalas || toHalalas(d.amount)), 0);

  // Check legacy disbursed aids that have no voucher ledger rows yet
  let legacyDisbursedHalalas = 0;
  for (const aid of aids) {
    const hasAnyVouchers = vouchers.some((d) => d.aidId === aid.id);
    if (hasAnyVouchers) continue;
    const rawStatus = aid.status;
    if (rawStatus === 'مرفوضة' || rawStatus === 'ملغاة') continue;

    let legacyH = 0;
    if (typeof aid.disbursedAmount === 'number' && Number.isFinite(aid.disbursedAmount)) {
      legacyH = Math.max(0, toHalalas(aid.disbursedAmount));
    } else if (rawStatus === 'تم الصرف' || rawStatus === 'صُرفت بالكامل') {
      legacyH = Math.max(0, toHalalas(aid.amount));
    }

    if (legacyH <= 0) continue;

    if (selectedYear !== undefined) {
      const dateStr =
        aid.lastDisbursementDate ||
        (aid.disbursementDate && aid.disbursementDate !== '—' ? aid.disbursementDate : aid.dueDate);
      const yr = Number((dateStr || '').slice(0, 4));
      if (yr !== selectedYear) continue;
    }

    legacyDisbursedHalalas += legacyH;
  }

  const sourceTotalH = activeVoucherHalalas + legacyDisbursedHalalas;

  // Guard: if callers passed empty arrays for marriageAidDisbursements & marriageAids (e.g. legacy call site)
  // while cash_transactions has real marriage_aid entries, keep cashLedger outflow so it's never silently dropped.
  if (vouchers.length === 0 && aids.length === 0 && cashLedgerMarriageAidOutflowHalalas > 0) {
    return cashLedgerMarriageAidOutflowHalalas;
  }

  return Math.max(0, sourceTotalH);
}

/**
 * SINGLE CENTRALIZED SOURCE OF TRUTH FOR SUPERVISION FUND BALANCE.
 * Formula:
 *   Current Cash Balance = Documented Opening Balance (0 unless explicitly documented)
 *                        + Total Actual Collected Income (effective subscription/founding payments + other non-qitta income)
 *                        - Total Actual General Expenses (non-reversed)
 *                        - Total Actual Marriage Aid Disbursed (partial or full actual disbursements only)
 *
 * Strictly excludes:
 * - Unpaid dues, uncollected founding fees, future scheduled years
 * - Approved/pending/rejected/cancelled/undisbursed marriage aid amounts
 * - Reversed payments, reversed expenses, reversed marriage aid disbursements
 * - Qittat (القطات — completely isolated independent financial pool)
 */
export function computeUnifiedFundBalance(
  input: UnifiedFundBalanceInput
): UnifiedFundBalanceResult {
  const openingBalanceHalalas = Math.round(input.openingBalanceHalalas ?? 0);
  const {
    payments,
    expenses,
    cashTransactions,
    marriageAids,
    marriageAidDisbursements,
    selectedYear,
  } = input;

  // 1. Pure Cash Ledger breakdown (strictly excluding Qittat)
  let cashLedgerTotalIncomeHalalas = 0;
  let cashLedgerTotalExpenseHalalas = 0;
  let cashLedgerSubscriptionNetHalalas = 0;
  let cashLedgerGeneralExpenseOutflowHalalas = 0;
  let cashLedgerMarriageAidOutflowHalalas = 0;
  let otherCashNetHalalas = 0;
  let cashLedgerQittaExcludedCount = 0;

  let yearCashMarriageOutflowHalalas = 0;

  for (const tx of cashTransactions) {
    if (tx.category === 'qitta' || tx.sourceType === 'qitta') {
      cashLedgerQittaExcludedCount += 1;
      continue;
    }
    const h = getCashTransactionHalalas(tx);
    if (tx.direction === 'income') {
      cashLedgerTotalIncomeHalalas += h;
    } else {
      cashLedgerTotalExpenseHalalas += h;
    }

    if (tx.category === 'subscription') {
      cashLedgerSubscriptionNetHalalas += tx.direction === 'income' ? h : -h;
    } else if (tx.category === 'general_expense') {
      cashLedgerGeneralExpenseOutflowHalalas += tx.direction === 'expense' ? h : -h;
    } else if (tx.category === 'marriage_aid') {
      cashLedgerMarriageAidOutflowHalalas += tx.direction === 'expense' ? h : -h;
      if (selectedYear !== undefined && tx.year === selectedYear) {
        yearCashMarriageOutflowHalalas += tx.direction === 'expense' ? h : -h;
      }
    } else if (tx.category === 'other') {
      otherCashNetHalalas += tx.direction === 'income' ? h : -h;
    }
  }

  cashLedgerGeneralExpenseOutflowHalalas = Math.max(0, cashLedgerGeneralExpenseOutflowHalalas);
  cashLedgerMarriageAidOutflowHalalas = Math.max(0, cashLedgerMarriageAidOutflowHalalas);
  yearCashMarriageOutflowHalalas = Math.max(0, yearCashMarriageOutflowHalalas);

  const cashLedgerBalanceHalalas =
    openingBalanceHalalas + cashLedgerTotalIncomeHalalas - cashLedgerTotalExpenseHalalas;

  // 2. Canonical cumulative actual revenues & outflows from verified sources
  //    (Guarantees 100% accuracy before AND after historical cash ledger migration)
  const effectivePayments = payments.filter(isEffectivePayment);
  const totalPaymentsHalalas = effectivePayments.reduce((sum, p) => sum + toHalalas(p.amount), 0);

  const activeExpenses = expenses.filter(isActiveExpense);
  const totalActiveExpensesHalalas = activeExpenses.reduce((sum, e) => sum + toHalalas(e.amount), 0);

  const totalMarriageAidDisbursedHalalas = computeActualMarriageAidDisbursedHalalas({
    marriageAids,
    marriageAidDisbursements,
    cashLedgerMarriageAidOutflowHalalas,
  });

  const totalActualIncomeHalalas =
    totalPaymentsHalalas + (otherCashNetHalalas > 0 ? otherCashNetHalalas : 0);
  const totalActualExpenseHalalas =
    totalActiveExpensesHalalas +
    totalMarriageAidDisbursedHalalas +
    (otherCashNetHalalas < 0 ? Math.abs(otherCashNetHalalas) : 0);

  const currentBalanceHalalas =
    openingBalanceHalalas + totalActualIncomeHalalas - totalActualExpenseHalalas;

  const unmigratedGapHalalas = currentBalanceHalalas - cashLedgerBalanceHalalas;
  const cashLedgerSynced = unmigratedGapHalalas === 0;

  // 3. Independent Selected Year net movement (does NOT change cumulative currentBalance)
  let selectedYearIncomeHalalas = 0;
  let selectedYearExpensesHalalas = 0;
  let selectedYearMarriageAidDisbursedHalalas = 0;
  let selectedYearNetFlowHalalas = 0;

  if (selectedYear !== undefined) {
    selectedYearIncomeHalalas = effectivePayments
      .filter((p) => p.year === selectedYear)
      .reduce((sum, p) => sum + toHalalas(p.amount), 0);
    selectedYearExpensesHalalas = activeExpenses
      .filter((e) => e.year === selectedYear)
      .reduce((sum, e) => sum + toHalalas(e.amount), 0);
    selectedYearMarriageAidDisbursedHalalas = computeActualMarriageAidDisbursedHalalas({
      marriageAids,
      marriageAidDisbursements,
      cashLedgerMarriageAidOutflowHalalas: yearCashMarriageOutflowHalalas,
      selectedYear,
    });
    selectedYearNetFlowHalalas =
      selectedYearIncomeHalalas -
      selectedYearExpensesHalalas -
      selectedYearMarriageAidDisbursedHalalas;
  }

  return {
    openingBalanceHalalas,
    openingBalance: fromHalalas(openingBalanceHalalas),

    totalPaymentsHalalas,
    totalPayments: fromHalalas(totalPaymentsHalalas),
    totalActiveExpensesHalalas,
    totalActiveExpenses: fromHalalas(totalActiveExpensesHalalas),
    totalMarriageAidDisbursedHalalas,
    totalMarriageAidDisbursed: fromHalalas(totalMarriageAidDisbursedHalalas),
    otherCashNetHalalas,
    otherCashNet: fromHalalas(otherCashNetHalalas),

    totalActualIncomeHalalas,
    totalActualIncome: fromHalalas(totalActualIncomeHalalas),
    totalActualExpenseHalalas,
    totalActualExpense: fromHalalas(totalActualExpenseHalalas),

    currentBalanceHalalas,
    currentBalance: fromHalalas(currentBalanceHalalas),

    cashLedgerTotalIncomeHalalas,
    cashLedgerTotalIncome: fromHalalas(cashLedgerTotalIncomeHalalas),
    cashLedgerTotalExpenseHalalas,
    cashLedgerTotalExpense: fromHalalas(cashLedgerTotalExpenseHalalas),
    cashLedgerBalanceHalalas,
    cashLedgerBalance: fromHalalas(cashLedgerBalanceHalalas),
    cashLedgerSubscriptionNetHalalas,
    cashLedgerGeneralExpenseOutflowHalalas,
    cashLedgerMarriageAidOutflowHalalas,
    cashLedgerQittaExcludedCount,
    cashLedgerSynced,
    unmigratedGapHalalas,
    unmigratedGap: fromHalalas(unmigratedGapHalalas),

    selectedYear,
    selectedYearIncomeHalalas,
    selectedYearIncome: fromHalalas(selectedYearIncomeHalalas),
    selectedYearExpensesHalalas,
    selectedYearExpenses: fromHalalas(selectedYearExpensesHalalas),
    selectedYearMarriageAidDisbursedHalalas,
    selectedYearMarriageAidDisbursed: fromHalalas(selectedYearMarriageAidDisbursedHalalas),
    selectedYearNetFlowHalalas,
    selectedYearNetFlow: fromHalalas(selectedYearNetFlowHalalas),
  };
}

/**
 * Sorts CashTransactions chronologically (oldest-to-newest by actual date, then createdAt, then id),
 * computes accurate runningBalanceHalalas excluding isolated Qittat, and returns newest-first for ledger view.
 */
export function annotateCashTransactionsRunningBalance(
  transactions: CashTransaction[],
  openingBalanceHalalas = 0
): CashTransaction[] {
  const chronological = [...transactions].sort((a, b) => {
    const dateDiff = (a.date || '').localeCompare(b.date || '');
    if (dateDiff !== 0) return dateDiff;
    const tsA = extractTimestampMs(a.createdAt, a.date);
    const tsB = extractTimestampMs(b.createdAt, b.date);
    if (tsA !== tsB) return tsA - tsB;
    return a.id.localeCompare(b.id);
  });

  let runningH = Math.round(openingBalanceHalalas);
  const computedChronological = chronological.map((tx) => {
    if (tx.category !== 'qitta' && tx.sourceType !== 'qitta') {
      const h = getCashTransactionHalalas(tx);
      runningH += tx.direction === 'income' ? h : -h;
    }
    return {
      ...tx,
      runningBalanceHalalas: runningH,
    };
  });

  return computedChronological.reverse();
}
