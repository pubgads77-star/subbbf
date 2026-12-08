import {
  CashTransaction,
  Expense,
  MarriageAid,
  MarriageAidDisbursement,
  PaymentRecord,
  YearConfig,
} from '../types';
import {
  fromHalalas,
  getDefaultActiveYear,
  isEffectivePayment,
  toHalalas,
} from './formatters';
import {
  computeFundLiquidityHalalas,
  computeMarriageAidAmounts,
  computeMarriageAidPortfolioSummary,
  computeNetGeneralExpensesCashOutflowHalalas,
  computeNetMarriageAidCashOutflowHalalas,
} from './marriageAid';
import {
  computeUnifiedFundBalance,
  isActiveExpense,
  isExpenseReversed,
} from './fundBalance';

export type ReconciliationActionType =
  | 'ADD_EXPENSE_CASH_TX'
  | 'ADD_PAYMENT_CASH_TX'
  | 'ADD_MARRIAGE_AID_CASH_TX'
  | 'SYNC_EXPENSE_AMOUNT_ADJUSTMENT'
  | 'REVERSE_DUPLICATE_CASH_TX'
  | 'MANUAL_REVIEW_ORPHAN';

export interface ReconciliationProposedAction {
  id: string;
  actionType: ReconciliationActionType;
  actionLabel: string;
  targetCollection: 'cash_transactions';
  originalRecordId: string;
  originalRef: string;
  originalDate: string;
  year: number;
  amount: number;
  amountHalalas: number;
  direction: 'income' | 'expense';
  category: CashTransaction['category'];
  sourceType: CashTransaction['sourceType'];
  entryType?: CashTransaction['entryType'];
  memberId?: string;
  memberName?: string;
  groupId?: string;
  groupName?: string;
  description: string;
  idempotencyKey: string;
  preservesHistory: true;
}

export interface HistoricalMigrationPlan {
  safeActions: ReconciliationProposedAction[];
  duplicateReversalActions: ReconciliationProposedAction[];
  flaggedOrphans: ReconciliationProposedAction[];
  totalNetImpactHalalas: number;
  totalNetImpact: number;
}

export interface UnmigratedExpenseItem {
  expense: Expense;
  amountHalalas: number;
}

export interface DuplicateCashTxGroup {
  sourceKey: string;
  category: CashTransaction['category'];
  transactions: CashTransaction[];
  extraHalalas: number;
}

export interface AmountMismatchExpenseItem {
  expense: Expense;
  cashTransactions: CashTransaction[];
  expenseHalalas: number;
  cashNetHalalas: number;
  differenceHalalas: number;
}

export interface FinancialReconciliationReport {
  generatedAtIso: string;
  selectedYear: number;
  balancesBySource: {
    sourceTruthCumulative: number;
    sourceTruthCumulativeHalalas: number;
    cashLedgerCumulative: number;
    cashLedgerCumulativeHalalas: number;
    currentLiquidityFormula: number;
    currentLiquidityFormulaHalalas: number;
    currentDashboardYearOnly: number;
    currentDashboardYearOnlyHalalas: number;
    selectedYearNetFlow: number;
    selectedYearNetFlowHalalas: number;
  };
  revenueAudit: {
    totalEffectivePayments: number;
    totalEffectivePaymentsHalalas: number;
    effectivePaymentsCount: number;
    reversedPaymentsCount: number;
    byYear: { year: number; total: number; totalHalalas: number; count: number }[];
    cashLedgerSubscriptionNet: number;
    cashLedgerSubscriptionNetHalalas: number;
    unmigratedPayments: PaymentRecord[];
    duplicatePaymentCashTxs: DuplicateCashTxGroup[];
    orphanedPaymentCashTxs: CashTransaction[];
  };
  expensesAudit: {
    totalRecordedExpenses: number;
    totalRecordedExpensesHalalas: number;
    recordedExpensesCount: number;
    byYear: { year: number; total: number; totalHalalas: number; count: number }[];
    cashLedgerGeneralExpenseNet: number;
    cashLedgerGeneralExpenseNetHalalas: number;
    migratedExpensesCount: number;
    unmigratedExpenses: UnmigratedExpenseItem[];
    unmigratedExpensesTotal: number;
    duplicateExpenseCashTxs: DuplicateCashTxGroup[];
    amountMismatchedExpenses: AmountMismatchExpenseItem[];
    orphanedExpenseCashTxs: CashTransaction[];
  };
  marriageAidAudit: {
    totalApprovedActiveAmount: number;
    undisbursedRemainingAmount: number;
    actualDisbursedFromVouchers: number;
    actualDisbursedFromVouchersHalalas: number;
    activeVouchersCount: number;
    reversedVouchersCount: number;
    legacyAidsWithoutVouchers: MarriageAid[];
    cashLedgerMarriageAidNet: number;
    cashLedgerMarriageAidNetHalalas: number;
    unmigratedDisbursements: MarriageAidDisbursement[];
    duplicateMarriageAidCashTxs: DuplicateCashTxGroup[];
    orphanedMarriageAidCashTxs: CashTransaction[];
  };
  otherCashTransactionsAudit: {
    qittaNetHalalas: number;
    otherNetHalalas: number;
    count: number;
  };
  variances: {
    dashboardVsLiquidityFormula: number;
    liquidityFormulaVsSourceTruth: number;
    cashLedgerVsSourceTruth: number;
    reasons: string[];
  };
  expectedReconciledBalance: number;
  expectedReconciledBalanceHalalas: number;
  isHealthyAndSynced: boolean;
  proposedActions: ReconciliationProposedAction[];
}

function getTxHalalas(tx: CashTransaction): number {
  return tx.amountHalalas ?? toHalalas(tx.amount);
}

function groupByYear<T extends { year: number }>(
  items: T[],
  getHalalas: (item: T) => number
): { year: number; total: number; totalHalalas: number; count: number }[] {
  const map = new Map<number, { totalHalalas: number; count: number }>();
  for (const item of items) {
    const yr = Number(item.year) || 0;
    const prev = map.get(yr) ?? { totalHalalas: 0, count: 0 };
    prev.totalHalalas += getHalalas(item);
    prev.count += 1;
    map.set(yr, prev);
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([year, val]) => ({
      year,
      total: fromHalalas(val.totalHalalas),
      totalHalalas: val.totalHalalas,
      count: val.count,
    }));
}

/**
 * Pure read-only Financial Reconciliation Engine.
 * Audits all primary sources (payments, expenses, marriage_aid_disbursements) against cash_transactions
 * without modifying or deleting any historical record.
 */
export function buildFinancialReconciliationReport(params: {
  payments: PaymentRecord[];
  expenses: Expense[];
  cashTransactions: CashTransaction[];
  marriageAids: MarriageAid[];
  marriageAidDisbursements: MarriageAidDisbursement[];
  yearConfigs: YearConfig[];
  selectedYear?: number;
}): FinancialReconciliationReport {
  const {
    payments,
    expenses,
    cashTransactions,
    marriageAids,
    marriageAidDisbursements,
    yearConfigs,
  } = params;

  const selectedYear = params.selectedYear ?? getDefaultActiveYear(yearConfigs);
  const proposedActions: ReconciliationProposedAction[] = [];

  // ==================== 1. REVENUE (PAYMENTS) AUDIT ====================
  const effectivePayments = payments.filter(isEffectivePayment);
  const reversedPaymentsCount = payments.length - effectivePayments.length;
  const totalEffectivePaymentsHalalas = effectivePayments.reduce(
    (sum, p) => sum + toHalalas(p.amount),
    0
  );
  const revenueByYear = groupByYear(effectivePayments, (p) => toHalalas(p.amount));

  const paymentById = new Map<string, PaymentRecord>();
  for (const p of payments) {
    paymentById.set(p.id, p);
  }

  const subCashTxs = cashTransactions.filter((t) => t.category === 'subscription');
  let cashLedgerSubscriptionNetHalalas = 0;
  for (const tx of subCashTxs) {
    const h = getTxHalalas(tx);
    cashLedgerSubscriptionNetHalalas += tx.direction === 'income' ? h : -h;
  }

  const subIncomeByPaymentId = new Map<string, CashTransaction[]>();
  const orphanedPaymentCashTxs: CashTransaction[] = [];

  for (const tx of subCashTxs) {
    if (tx.direction !== 'income') continue;
    const linked =
      (tx.sourceId && paymentById.get(tx.sourceId)) ||
      effectivePayments.find((p) => p.cashTransactionId === tx.id);
    if (linked) {
      const list = subIncomeByPaymentId.get(linked.id) ?? [];
      list.push(tx);
      subIncomeByPaymentId.set(linked.id, list);
    } else {
      orphanedPaymentCashTxs.push(tx);
      proposedActions.push({
        id: `orphan-pay-${tx.id}`,
        actionType: 'MANUAL_REVIEW_ORPHAN',
        actionLabel: 'مراجعة قيد إيراد اشتراك يتيم في دفتر النقدية',
        targetCollection: 'cash_transactions',
        originalRecordId: tx.id,
        originalRef: tx.sourceId || tx.id,
        originalDate: tx.date,
        year: tx.year,
        amount: fromHalalas(getTxHalalas(tx)),
        amountHalalas: getTxHalalas(tx),
        direction: tx.direction,
        category: 'subscription',
        sourceType: 'subscription',
        description: tx.description || 'قيد اشتراك غير مرتبط بسجل دفعة',
        idempotencyKey: tx.idempotencyKey || `orphan_${tx.id}`,
        preservesHistory: true,
      });
    }
  }

  const unmigratedPayments: PaymentRecord[] = [];
  const duplicatePaymentCashTxs: DuplicateCashTxGroup[] = [];

  for (const p of effectivePayments) {
    const matched = subIncomeByPaymentId.get(p.id) ?? [];
    if (matched.length === 0) {
      unmigratedPayments.push(p);
      const h = toHalalas(p.amount);
      proposedActions.push({
        id: `add-pay-${p.id}`,
        actionType: 'ADD_PAYMENT_CASH_TX',
        actionLabel: 'ترحيل دفعة اشتراك قديمة غير مرحلة إلى دفتر النقدية',
        targetCollection: 'cash_transactions',
        originalRecordId: p.id,
        originalRef: p.receiptNumber || p.id,
        originalDate: p.date,
        year: p.year,
        amount: fromHalalas(h),
        amountHalalas: h,
        direction: 'income',
        category: 'subscription',
        sourceType: 'subscription',
        entryType: 'entry',
        memberId: p.memberId,
        memberName: p.memberName,
        groupId: p.groupId,
        groupName: p.groupName,
        description: `ترحيل سداد اشتراك (${p.receiptNumber || p.id.slice(0, 8)}): ${p.memberName} - سنة ${p.year}`,
        idempotencyKey: `cash_migration_payment_${p.id}`,
        preservesHistory: true,
      });
    } else if (matched.length > 1) {
      const sumMatchedH = matched.reduce((s, t) => s + getTxHalalas(t), 0);
      const extraH = Math.max(0, sumMatchedH - toHalalas(p.amount));
      duplicatePaymentCashTxs.push({
        sourceKey: p.id,
        category: 'subscription',
        transactions: matched,
        extraHalalas: extraH,
      });
      if (extraH > 0) {
        proposedActions.push({
          id: `dup-pay-${p.id}`,
          actionType: 'REVERSE_DUPLICATE_CASH_TX',
          actionLabel: 'إنشاء قيد عكس محاسبي لتكرار دفعة اشتراك في دفتر النقدية',
          targetCollection: 'cash_transactions',
          originalRecordId: p.id,
          originalRef: p.receiptNumber || p.id,
          originalDate: p.date,
          year: p.year,
          amount: fromHalalas(extraH),
          amountHalalas: extraH,
          direction: 'expense',
          category: 'subscription',
          sourceType: 'subscription',
          entryType: 'reversal',
          memberId: p.memberId,
          memberName: p.memberName,
          groupId: p.groupId,
          groupName: p.groupName,
          description: `عكس تكرار ترحيل دفعة اشتراك (${p.receiptNumber || p.id.slice(0, 8)})`,
          idempotencyKey: `cash_reversal_dup_payment_${p.id}`,
          preservesHistory: true,
        });
      }
    }
  }

  // ==================== 2. GENERAL EXPENSES AUDIT ====================
  const activeExpensesList = expenses.filter(isActiveExpense);
  const totalRecordedExpensesHalalas = activeExpensesList.reduce(
    (sum, e) => sum + toHalalas(e.amount),
    0
  );
  const expensesByYear = groupByYear(activeExpensesList, (e) => toHalalas(e.amount));

  const expenseById = new Map<string, Expense>();
  for (const e of expenses) {
    expenseById.set(e.id, e);
  }

  const generalExpCashTxs = cashTransactions.filter((t) => t.category === 'general_expense');
  const cashLedgerGeneralExpenseNetHalalas =
    computeNetGeneralExpensesCashOutflowHalalas(cashTransactions);

  const cashByExpenseId = new Map<string, CashTransaction[]>();
  const orphanedExpenseCashTxs: CashTransaction[] = [];

  for (const tx of generalExpCashTxs) {
    // Match by sourceId, cashTransactionId, or idempotencyKey (`expense_<id>`, `cash_migration_expense_<id>`, `cash_rev_expense_<id>`)
    let matchedExp: Expense | undefined =
      (tx.sourceId ? expenseById.get(tx.sourceId) : undefined) ||
      expenses.find(
        (e) => e.cashTransactionId === tx.id || e.reversalCashTransactionId === tx.id
      );

    if (!matchedExp && tx.idempotencyKey?.startsWith('expense_')) {
      const strippedId = tx.idempotencyKey.replace(/^expense_/, '');
      matchedExp = expenseById.get(strippedId);
    }
    if (!matchedExp && tx.idempotencyKey?.startsWith('cash_migration_expense_')) {
      const strippedId = tx.idempotencyKey.replace(/^cash_migration_expense_/, '');
      matchedExp = expenseById.get(strippedId);
    }
    if (!matchedExp && tx.idempotencyKey?.startsWith('cash_rev_expense_')) {
      const strippedId = tx.idempotencyKey.replace(/^cash_rev_expense_/, '');
      matchedExp = expenseById.get(strippedId);
    }

    if (matchedExp) {
      const list = cashByExpenseId.get(matchedExp.id) ?? [];
      list.push(tx);
      cashByExpenseId.set(matchedExp.id, list);
    } else {
      orphanedExpenseCashTxs.push(tx);
      proposedActions.push({
        id: `orphan-exp-${tx.id}`,
        actionType: 'MANUAL_REVIEW_ORPHAN',
        actionLabel: 'مراجعة قيد مصروف في دفتر النقدية غير مرتبط بسجل في جدول المصروفات',
        targetCollection: 'cash_transactions',
        originalRecordId: tx.id,
        originalRef: tx.sourceId || tx.id,
        originalDate: tx.date,
        year: tx.year,
        amount: fromHalalas(getTxHalalas(tx)),
        amountHalalas: getTxHalalas(tx),
        direction: tx.direction,
        category: 'general_expense',
        sourceType: 'general_expense',
        description: tx.description || 'قيد مصروف عام غير مرتبط',
        idempotencyKey: tx.idempotencyKey || `orphan_${tx.id}`,
        preservesHistory: true,
      });
    }
  }

  let migratedExpensesCount = 0;
  const unmigratedExpenses: UnmigratedExpenseItem[] = [];
  const duplicateExpenseCashTxs: DuplicateCashTxGroup[] = [];
  const amountMismatchedExpenses: AmountMismatchExpenseItem[] = [];

  for (const exp of expenses) {
    const expH = isExpenseReversed(exp) ? 0 : toHalalas(exp.amount);
    const linkedTxs = cashByExpenseId.get(exp.id) ?? [];
    if (linkedTxs.length === 0) {
      if (isExpenseReversed(exp)) {
        migratedExpensesCount += 1;
        continue;
      }
      unmigratedExpenses.push({ expense: exp, amountHalalas: expH });
      proposedActions.push({
        id: `add-exp-${exp.id}`,
        actionType: 'ADD_EXPENSE_CASH_TX',
        actionLabel: 'ترحيل مصروف تاريخي غير مرحّل إلى دفتر الحركات النقدية',
        targetCollection: 'cash_transactions',
        originalRecordId: exp.id,
        originalRef: exp.operationNumber || exp.id,
        originalDate: exp.date,
        year: exp.year,
        amount: fromHalalas(expH),
        amountHalalas: expH,
        direction: 'expense',
        category: 'general_expense',
        sourceType: 'general_expense',
        entryType: 'entry',
        description: `ترحيل مصروف (${exp.operationNumber}): ${exp.title}`,
        idempotencyKey: `cash_migration_expense_${exp.id}`,
        preservesHistory: true,
      });
    } else {
      const cashNetH = linkedTxs.reduce(
        (s, t) => s + (t.direction === 'expense' ? getTxHalalas(t) : -getTxHalalas(t)),
        0
      );
      const expenseEntriesCount = linkedTxs.filter(
        (t) => t.direction === 'expense' && t.entryType !== 'adjustment'
      ).length;
      if (expenseEntriesCount > 1 && cashNetH > expH) {
        const extraH = cashNetH - expH;
        duplicateExpenseCashTxs.push({
          sourceKey: exp.id,
          category: 'general_expense',
          transactions: linkedTxs,
          extraHalalas: extraH,
        });
        proposedActions.push({
          id: `dup-exp-${exp.id}`,
          actionType: 'REVERSE_DUPLICATE_CASH_TX',
          actionLabel: 'إنشاء قيد عكس لتكرار ترحيل مصروف في دفتر النقدية',
          targetCollection: 'cash_transactions',
          originalRecordId: exp.id,
          originalRef: exp.operationNumber || exp.id,
          originalDate: exp.date,
          year: exp.year,
          amount: fromHalalas(extraH),
          amountHalalas: extraH,
          direction: 'income',
          category: 'general_expense',
          sourceType: 'general_expense',
          entryType: 'reversal',
          description: `عكس تكرار قيد مصروف (${exp.operationNumber}): ${exp.title}`,
          idempotencyKey: `cash_reversal_dup_expense_${exp.id}`,
          preservesHistory: true,
        });
      } else if (cashNetH !== expH) {
        const diffH = expH - cashNetH;
        amountMismatchedExpenses.push({
          expense: exp,
          cashTransactions: linkedTxs,
          expenseHalalas: expH,
          cashNetHalalas: cashNetH,
          differenceHalalas: diffH,
        });
        proposedActions.push({
          id: `sync-exp-${exp.id}`,
          actionType: 'SYNC_EXPENSE_AMOUNT_ADJUSTMENT',
          actionLabel: 'إضافة قيد تسوية فرق مبلغ لمصروف تم تعديله أو عكسه مسبقاً',
          targetCollection: 'cash_transactions',
          originalRecordId: exp.id,
          originalRef: exp.operationNumber || exp.id,
          originalDate: exp.date,
          year: exp.year,
          amount: fromHalalas(Math.abs(diffH)),
          amountHalalas: Math.abs(diffH),
          direction: diffH > 0 ? 'expense' : 'income',
          category: 'general_expense',
          sourceType: 'general_expense',
          entryType: 'adjustment',
          description: `تسوية فرق تعديل مصروف (${exp.operationNumber}): ${exp.title}`,
          idempotencyKey: `cash_adjust_expense_${exp.id}_${expH}`,
          preservesHistory: true,
        });
      } else {
        migratedExpensesCount += 1;
      }
    }
  }

  const unmigratedExpensesTotal = fromHalalas(
    unmigratedExpenses.reduce((s, item) => s + item.amountHalalas, 0)
  );

  // ==================== 3. MARRIAGE AID AUDIT ====================
  const aidSummary = computeMarriageAidPortfolioSummary(
    marriageAids,
    marriageAidDisbursements
  );
  const activeVouchers = marriageAidDisbursements.filter(
    (d) => d.entryType === 'disbursement' && !d.isReversed
  );
  const reversedVouchersCount = marriageAidDisbursements.filter(
    (d) => d.entryType === 'disbursement' && d.isReversed
  ).length;

  const voucherDisbursedHalalas = activeVouchers.reduce(
    (s, d) => s + (d.amountHalalas || toHalalas(d.amount)),
    0
  );

  // Check if any legacy marriage_aid record indicates disbursed funds without vouchers
  const legacyAidsWithoutVouchers: MarriageAid[] = [];
  let legacyAidDisbursedWithoutVouchersH = 0;
  for (const aid of marriageAids) {
    const hasAnyVouchersForAid = marriageAidDisbursements.some((d) => d.aidId === aid.id);
    if (!hasAnyVouchersForAid) {
      const computed = computeMarriageAidAmounts(aid, []);
      if (
        computed.canonicalStatus !== 'ملغاة' &&
        computed.canonicalStatus !== 'مرفوضة' &&
        computed.disbursedHalalas > 0
      ) {
        legacyAidsWithoutVouchers.push(aid);
        legacyAidDisbursedWithoutVouchersH += computed.disbursedHalalas;
      }
    }
  }

  const actualDisbursedFromVouchersHalalas =
    voucherDisbursedHalalas + legacyAidDisbursedWithoutVouchersH;

  const maCashTxs = cashTransactions.filter((t) => t.category === 'marriage_aid');
  const cashLedgerMarriageAidNetHalalas =
    computeNetMarriageAidCashOutflowHalalas(cashTransactions);

  const disbById = new Map<string, MarriageAidDisbursement>();
  for (const d of marriageAidDisbursements) {
    disbById.set(d.id, d);
  }
  const aidById = new Map<string, MarriageAid>();
  for (const a of marriageAids) {
    aidById.set(a.id, a);
  }

  const maExpenseBySourceId = new Map<string, CashTransaction[]>();
  const orphanedMarriageAidCashTxs: CashTransaction[] = [];

  for (const tx of maCashTxs) {
    if (tx.direction !== 'expense') continue;
    const matchedDisb = tx.sourceId ? disbById.get(tx.sourceId) : undefined;
    const matchedAid = !matchedDisb && tx.sourceId ? aidById.get(tx.sourceId) : undefined;
    if (matchedDisb) {
      const list = maExpenseBySourceId.get(matchedDisb.id) ?? [];
      list.push(tx);
      maExpenseBySourceId.set(matchedDisb.id, list);
    } else if (matchedAid) {
      const list = maExpenseBySourceId.get(matchedAid.id) ?? [];
      list.push(tx);
      maExpenseBySourceId.set(matchedAid.id, list);
    } else {
      orphanedMarriageAidCashTxs.push(tx);
      proposedActions.push({
        id: `orphan-ma-${tx.id}`,
        actionType: 'MANUAL_REVIEW_ORPHAN',
        actionLabel: 'مراجعة قيد معونة زواج في دفتر النقدية غير مرتبط بسند صرف',
        targetCollection: 'cash_transactions',
        originalRecordId: tx.id,
        originalRef: tx.sourceId || tx.id,
        originalDate: tx.date,
        year: tx.year,
        amount: fromHalalas(getTxHalalas(tx)),
        amountHalalas: getTxHalalas(tx),
        direction: tx.direction,
        category: 'marriage_aid',
        sourceType: 'marriage_aid',
        description: tx.description || 'قيد معونة زواج غير مرتبط',
        idempotencyKey: tx.idempotencyKey || `orphan_${tx.id}`,
        preservesHistory: true,
      });
    }
  }

  const unmigratedDisbursements: MarriageAidDisbursement[] = [];
  const duplicateMarriageAidCashTxs: DuplicateCashTxGroup[] = [];

  for (const d of activeVouchers) {
    const matched = maExpenseBySourceId.get(d.id) ?? [];
    if (matched.length === 0) {
      unmigratedDisbursements.push(d);
      const h = d.amountHalalas || toHalalas(d.amount);
      proposedActions.push({
        id: `add-mad-${d.id}`,
        actionType: 'ADD_MARRIAGE_AID_CASH_TX',
        actionLabel: 'ترحيل سند صرف معونة زواج فعلي إلى دفتر النقدية',
        targetCollection: 'cash_transactions',
        originalRecordId: d.id,
        originalRef: d.voucherNumber,
        originalDate: d.disbursementDate,
        year: Number(d.disbursementDate.slice(0, 4)) || selectedYear,
        amount: fromHalalas(h),
        amountHalalas: h,
        direction: 'expense',
        category: 'marriage_aid',
        sourceType: 'marriage_aid',
        entryType: 'entry',
        memberId: d.memberId,
        memberName: d.memberNameSnapshot,
        groupId: d.groupIdSnapshot,
        groupName: d.groupNameSnapshot,
        description: `ترحيل صرف معونة زواج (${d.voucherNumber}): ${d.memberNameSnapshot}`,
        idempotencyKey: `cash_migration_mad_${d.id}`,
        preservesHistory: true,
      });
    } else if (matched.length > 1) {
      const h = d.amountHalalas || toHalalas(d.amount);
      const sumMatchedH = matched.reduce((s, t) => s + getTxHalalas(t), 0);
      const extraH = Math.max(0, sumMatchedH - h);
      duplicateMarriageAidCashTxs.push({
        sourceKey: d.id,
        category: 'marriage_aid',
        transactions: matched,
        extraHalalas: extraH,
      });
      if (extraH > 0) {
        proposedActions.push({
          id: `dup-mad-${d.id}`,
          actionType: 'REVERSE_DUPLICATE_CASH_TX',
          actionLabel: 'إنشاء قيد عكس لتكرار سند صرف معونة زواج في دفتر النقدية',
          targetCollection: 'cash_transactions',
          originalRecordId: d.id,
          originalRef: d.voucherNumber,
          originalDate: d.disbursementDate,
          year: Number(d.disbursementDate.slice(0, 4)) || selectedYear,
          amount: fromHalalas(extraH),
          amountHalalas: extraH,
          direction: 'income',
          category: 'marriage_aid',
          sourceType: 'marriage_aid',
          entryType: 'reversal',
          memberId: d.memberId,
          memberName: d.memberNameSnapshot,
          groupId: d.groupIdSnapshot,
          groupName: d.groupNameSnapshot,
          description: `عكس تكرار قيد صرف معونة (${d.voucherNumber})`,
          idempotencyKey: `cash_reversal_dup_mad_${d.id}`,
          preservesHistory: true,
        });
      }
    }
  }

  // ==================== 4. OTHER CASH TRANSACTIONS & BALANCES BY SOURCE ====================
  let qittaNetHalalas = 0;
  let otherNetHalalas = 0;
  let otherCount = 0;
  let totalCashIncomeH = 0;
  let totalCashExpenseH = 0;

  for (const tx of cashTransactions) {
    const h = getTxHalalas(tx);
    if (tx.category === 'qitta' || tx.sourceType === 'qitta') {
      qittaNetHalalas += tx.direction === 'income' ? h : -h;
      otherCount += 1;
      continue;
    }

    if (tx.direction === 'income') totalCashIncomeH += h;
    else totalCashExpenseH += h;

    if (tx.category === 'other') {
      otherNetHalalas += tx.direction === 'income' ? h : -h;
      otherCount += 1;
    }
  }

  const cashLedgerCumulativeHalalas = totalCashIncomeH - totalCashExpenseH;

  // Source Truth Cumulative Balance = Effective Payments - Active General Expenses - Actual Disbursed Marriage Aids
  const unifiedSummary = computeUnifiedFundBalance({
    payments,
    expenses,
    cashTransactions,
    marriageAids,
    marriageAidDisbursements,
    selectedYear,
  });

  const sourceTruthCumulativeHalalas =
    totalEffectivePaymentsHalalas -
    totalRecordedExpensesHalalas -
    actualDisbursedFromVouchersHalalas +
    otherNetHalalas;

  // Current computeFundLiquidityHalalas output (now unified with computeUnifiedFundBalance)
  const liquidityCurrent = computeFundLiquidityHalalas(
    payments,
    expenses,
    cashTransactions,
    { marriageAids, marriageAidDisbursements }
  );

  // Selected-year net cash flow (used as separate yearly indicator on Dashboard)
  const yearPaymentsH = effectivePayments
    .filter((p) => p.year === selectedYear)
    .reduce((s, p) => s + toHalalas(p.amount), 0);
  const yearExpensesH = activeExpensesList
    .filter((e) => e.year === selectedYear)
    .reduce((s, e) => s + toHalalas(e.amount), 0);
  const yearMarriageOutflowH = unifiedSummary.selectedYearMarriageAidDisbursedHalalas;
  const currentDashboardYearOnlyHalalas =
    yearPaymentsH - yearExpensesH - yearMarriageOutflowH;

  // ==================== 5. VARIANCES & EXPLANATIONS ====================
  const dashboardVsLiquidityHalalas =
    liquidityCurrent.netBalanceHalalas - currentDashboardYearOnlyHalalas;
  const liquidityVsSourceTruthHalalas =
    liquidityCurrent.netBalanceHalalas - sourceTruthCumulativeHalalas;
  const cashLedgerVsSourceTruthHalalas =
    cashLedgerCumulativeHalalas - sourceTruthCumulativeHalalas;

  const reasons: string[] = [];

  if (dashboardVsLiquidityHalalas !== 0) {
    reasons.push(
      `الفرق بين صيغة الشاشة الرئيسية (سنة ${selectedYear} فقط: ${fromHalalas(
        currentDashboardYearOnlyHalalas
      )} ر.س) وصيغة معونة الزواج/المصروفات (تراكمي: ${liquidityCurrent.netBalance} ر.س) هو ${fromHalalas(
        dashboardVsLiquidityHalalas
      )} ر.س بسبب عدم احتساب أرصدة السنوات الأخرى في بطاقة الشاشة الرئيسية.`
    );
  }
  if (unmigratedExpenses.length > 0) {
    reasons.push(
      `يوجد ${unmigratedExpenses.length} مصروف(ات) مسجلة في جدول المصروفات بقيمة إجمالية ${unmigratedExpensesTotal} ر.س لم تُرحّل بعد إلى دفتر الحركات النقدية (cash_transactions).`
    );
  }
  if (duplicateExpenseCashTxs.length > 0) {
    reasons.push(
      `يوجد ${duplicateExpenseCashTxs.length} حالة تكرار لقيود مصروفات عامة في دفتر الحركات النقدية.`
    );
  }
  if (amountMismatchedExpenses.length > 0) {
    reasons.push(
      `يوجد ${amountMismatchedExpenses.length} مصروف(ات) تغيرت قيمتها في جدول المصروفات بينما بقي قيدها في دفتر الحركات النقدية بالمبلغ القديم.`
    );
  }
  if (unmigratedPayments.length > 0) {
    reasons.push(
      `يوجد ${unmigratedPayments.length} دفعة(ات) سداد فعلية في جدول المدفوعات غير مرحلة إلى دفتر الحركات النقدية.`
    );
  }
  if (unmigratedDisbursements.length > 0) {
    reasons.push(
      `يوجد ${unmigratedDisbursements.length} سند(ات) صرف معونة زواج غير مرحلة في دفتر الحركات النقدية.`
    );
  }
  if (legacyAidsWithoutVouchers.length > 0) {
    reasons.push(
      `يوجد ${legacyAidsWithoutVouchers.length} سجل(ات) معونة زواج قديمة مصروفة قبل اعتماد دفتر السندات المستقل بقيمة ${fromHalalas(
        legacyAidDisbursedWithoutVouchersH
      )} ر.س.`
    );
  }
  if (orphanedExpenseCashTxs.length + orphanedPaymentCashTxs.length + orphanedMarriageAidCashTxs.length > 0) {
    reasons.push(
      `توجد قيود في دفتر الحركات النقدية (${
        orphanedExpenseCashTxs.length +
        orphanedPaymentCashTxs.length +
        orphanedMarriageAidCashTxs.length
      }) غير مرتبطة بسجل أصلي مطابق وتحتاج مراجعة قبل أي تسوية.`
    );
  }
  if (reasons.length === 0) {
    reasons.push('جميع المصادر المالية ودفتر الحركات النقدية متطابقة تماماً ولا توجد فروقات.');
  }

  const isHealthyAndSynced =
    unmigratedPayments.length === 0 &&
    duplicatePaymentCashTxs.length === 0 &&
    orphanedPaymentCashTxs.length === 0 &&
    unmigratedExpenses.length === 0 &&
    duplicateExpenseCashTxs.length === 0 &&
    amountMismatchedExpenses.length === 0 &&
    orphanedExpenseCashTxs.length === 0 &&
    unmigratedDisbursements.length === 0 &&
    duplicateMarriageAidCashTxs.length === 0 &&
    orphanedMarriageAidCashTxs.length === 0 &&
    cashLedgerVsSourceTruthHalalas === 0;

  return {
    generatedAtIso: new Date().toISOString(),
    selectedYear,
    balancesBySource: {
      sourceTruthCumulative: fromHalalas(sourceTruthCumulativeHalalas),
      sourceTruthCumulativeHalalas,
      cashLedgerCumulative: fromHalalas(cashLedgerCumulativeHalalas),
      cashLedgerCumulativeHalalas,
      currentLiquidityFormula: liquidityCurrent.netBalance,
      currentLiquidityFormulaHalalas: liquidityCurrent.netBalanceHalalas,
      currentDashboardYearOnly: fromHalalas(currentDashboardYearOnlyHalalas),
      currentDashboardYearOnlyHalalas,
      selectedYearNetFlow: fromHalalas(currentDashboardYearOnlyHalalas),
      selectedYearNetFlowHalalas: currentDashboardYearOnlyHalalas,
    },
    revenueAudit: {
      totalEffectivePayments: fromHalalas(totalEffectivePaymentsHalalas),
      totalEffectivePaymentsHalalas,
      effectivePaymentsCount: effectivePayments.length,
      reversedPaymentsCount,
      byYear: revenueByYear,
      cashLedgerSubscriptionNet: fromHalalas(cashLedgerSubscriptionNetHalalas),
      cashLedgerSubscriptionNetHalalas,
      unmigratedPayments,
      duplicatePaymentCashTxs,
      orphanedPaymentCashTxs,
    },
    expensesAudit: {
      totalRecordedExpenses: fromHalalas(totalRecordedExpensesHalalas),
      totalRecordedExpensesHalalas,
      recordedExpensesCount: activeExpensesList.length,
      byYear: expensesByYear,
      cashLedgerGeneralExpenseNet: fromHalalas(cashLedgerGeneralExpenseNetHalalas),
      cashLedgerGeneralExpenseNetHalalas,
      migratedExpensesCount,
      unmigratedExpenses,
      unmigratedExpensesTotal,
      duplicateExpenseCashTxs,
      amountMismatchedExpenses,
      orphanedExpenseCashTxs,
    },
    marriageAidAudit: {
      totalApprovedActiveAmount: aidSummary.totalApprovedAmount,
      undisbursedRemainingAmount: aidSummary.totalRemainingAmount,
      actualDisbursedFromVouchers: fromHalalas(actualDisbursedFromVouchersHalalas),
      actualDisbursedFromVouchersHalalas,
      activeVouchersCount: activeVouchers.length,
      reversedVouchersCount,
      legacyAidsWithoutVouchers,
      cashLedgerMarriageAidNet: fromHalalas(cashLedgerMarriageAidNetHalalas),
      cashLedgerMarriageAidNetHalalas,
      unmigratedDisbursements,
      duplicateMarriageAidCashTxs,
      orphanedMarriageAidCashTxs,
    },
    otherCashTransactionsAudit: {
      qittaNetHalalas,
      otherNetHalalas,
      count: otherCount,
    },
    variances: {
      dashboardVsLiquidityFormula: fromHalalas(dashboardVsLiquidityHalalas),
      liquidityFormulaVsSourceTruth: fromHalalas(liquidityVsSourceTruthHalalas),
      cashLedgerVsSourceTruth: fromHalalas(cashLedgerVsSourceTruthHalalas),
      reasons,
    },
    expectedReconciledBalance: fromHalalas(sourceTruthCumulativeHalalas),
    expectedReconciledBalanceHalalas: sourceTruthCumulativeHalalas,
    isHealthyAndSynced,
    proposedActions,
  };
}

/**
 * Splits a Reconciliation Report into safe idempotent migration actions vs manual-review items.
 * Never deletes or guesses ambiguous records.
 */
export function planHistoricalCashMigration(
  report: FinancialReconciliationReport,
  options?: { includeDuplicateReversals?: boolean }
): HistoricalMigrationPlan {
  const safeTypes = new Set<ReconciliationActionType>([
    'ADD_EXPENSE_CASH_TX',
    'ADD_PAYMENT_CASH_TX',
    'ADD_MARRIAGE_AID_CASH_TX',
    'SYNC_EXPENSE_AMOUNT_ADJUSTMENT',
  ]);
  const safeActions = report.proposedActions.filter(
    (a) =>
      safeTypes.has(a.actionType) ||
      (Boolean(options?.includeDuplicateReversals) &&
        a.actionType === 'REVERSE_DUPLICATE_CASH_TX')
  );
  const duplicateReversalActions = report.proposedActions.filter(
    (a) => a.actionType === 'REVERSE_DUPLICATE_CASH_TX'
  );
  const flaggedOrphans = report.proposedActions.filter(
    (a) => a.actionType === 'MANUAL_REVIEW_ORPHAN'
  );

  const totalNetImpactHalalas = safeActions.reduce(
    (sum, a) => sum + (a.direction === 'income' ? a.amountHalalas : -a.amountHalalas),
    0
  );

  return {
    safeActions,
    duplicateReversalActions,
    flaggedOrphans,
    totalNetImpactHalalas,
    totalNetImpact: fromHalalas(totalNetImpactHalalas),
  };
}
