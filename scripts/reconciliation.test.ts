import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFinancialReconciliationReport } from '../src/utils/reconciliation';
import type {
  CashTransaction,
  Expense,
  MarriageAid,
  MarriageAidDisbursement,
  PaymentRecord,
  YearConfig,
} from '../src/types';

const YEARS: YearConfig[] = [
  { year: 2025, foundingFee: 1000, monthlyFee: 100, monthsCount: 12, status: 'مغلقة', isCurrent: false },
  { year: 2026, foundingFee: 1000, monthlyFee: 100, monthsCount: 12, status: 'نشطة', isCurrent: true },
];

test('1. Detects multi-year dashboard gap and unmigrated historical expenses without mutating records', () => {
  const payments: PaymentRecord[] = [
    {
      id: 'pay-2025',
      receiptNumber: 'REC-2025-0001',
      memberId: 'm1',
      memberName: 'عضو 1',
      nationalId: '1011223344',
      groupId: 'g1',
      groupName: 'مجموعة 1',
      year: 2025,
      monthsLabel: 'سنة 2025',
      allocatedMonthIndices: [0, 1],
      dueAmount: 5000,
      amount: 5000,
      remainingAmount: 0,
      paymentMethod: 'تحويل بنكي',
      date: '2025-11-10',
      status: 'مسدد',
      notes: '',
    },
    {
      id: 'pay-2026',
      receiptNumber: 'REC-2026-0001',
      memberId: 'm1',
      memberName: 'عضو 1',
      nationalId: '1011223344',
      groupId: 'g1',
      groupName: 'مجموعة 1',
      year: 2026,
      monthsLabel: 'سنة 2026',
      allocatedMonthIndices: [0],
      dueAmount: 1000,
      amount: 1000,
      remainingAmount: 0,
      paymentMethod: 'تحويل بنكي',
      date: '2026-01-15',
      status: 'مسدد',
      notes: '',
    },
  ];

  const expenses: Expense[] = [
    {
      id: 'exp-legacy',
      operationNumber: 'EXP-2026-0001',
      year: 2026,
      title: 'مصروف تاريخي غير مرحل',
      reason: 'صيانة',
      category: 'صيانة ومرافق',
      amount: 2000,
      balanceBefore: 6000,
      balanceAfter: 4000,
      date: '2026-02-01',
      recordedBy: 'مدير الصندوق',
      notes: '',
    },
    {
      id: 'exp-migrated',
      operationNumber: 'EXP-2026-0002',
      year: 2026,
      title: 'مصروف مرحل',
      reason: 'ضيافة',
      category: 'ضيافة ومناسبات',
      amount: 500,
      balanceBefore: 4000,
      balanceAfter: 3500,
      date: '2026-02-10',
      recordedBy: 'مدير الصندوق',
      notes: '',
      cashTransactionId: 'tx-exp-2',
    },
  ];

  const cashTransactions: CashTransaction[] = [
    {
      id: 'tx-pay-1',
      direction: 'income',
      category: 'subscription',
      amount: 5000,
      amountHalalas: 500000,
      date: '2025-11-10',
      year: 2025,
      sourceType: 'subscription',
      sourceId: 'pay-2025',
      idempotencyKey: 'cash_pay_2025',
      createdAt: '2025-11-10',
    },
    {
      id: 'tx-pay-2',
      direction: 'income',
      category: 'subscription',
      amount: 1000,
      amountHalalas: 100000,
      date: '2026-01-15',
      year: 2026,
      sourceType: 'subscription',
      sourceId: 'pay-2026',
      idempotencyKey: 'cash_pay_2026',
      createdAt: '2026-01-15',
    },
    {
      id: 'tx-exp-2',
      direction: 'expense',
      category: 'general_expense',
      amount: 500,
      amountHalalas: 50000,
      date: '2026-02-10',
      year: 2026,
      sourceType: 'general_expense',
      sourceId: 'exp-migrated',
      idempotencyKey: 'expense_exp-migrated',
      createdAt: '2026-02-10',
    },
  ];

  const report = buildFinancialReconciliationReport({
    payments,
    expenses,
    cashTransactions,
    marriageAids: [],
    marriageAidDisbursements: [],
    yearConfigs: YEARS,
    selectedYear: 2026,
  });

  // Primary truth: (5000 + 1000) - (2000 + 500) = 3500
  assert.equal(report.expectedReconciledBalance, 3500);
  assert.equal(report.balancesBySource.sourceTruthCumulative, 3500);
  // Dashboard year 2026 only: 1000 - 2500 = -1500
  assert.equal(report.balancesBySource.currentDashboardYearOnly, -1500);
  // Unified liquidity formula includes unmigrated exp-legacy (2000) + tx-exp-2 (500) -> 3500
  assert.equal(report.balancesBySource.currentLiquidityFormula, 3500);
  assert.equal(report.expensesAudit.migratedExpensesCount, 1);
  assert.equal(report.expensesAudit.unmigratedExpenses.length, 1);
  assert.equal(report.expensesAudit.unmigratedExpenses[0].expense.id, 'exp-legacy');
  assert.equal(report.expensesAudit.unmigratedExpensesTotal, 2000);
  assert.equal(report.isHealthyAndSynced, false);

  const expAction = report.proposedActions.find((a) => a.originalRecordId === 'exp-legacy');
  assert.ok(expAction);
  assert.equal(expAction.actionType, 'ADD_EXPENSE_CASH_TX');
  assert.equal(expAction.originalDate, '2026-02-01');
  assert.equal(expAction.amount, 2000);
  assert.equal(expAction.preservesHistory, true);
});

test('2. Detects duplicate general_expense entries and amount mismatches without ignoring Marriage Aid rules', () => {
  const payments: PaymentRecord[] = [
    {
      id: 'p1',
      receiptNumber: 'REC-2026-1',
      memberId: 'm1',
      memberName: 'عضو 1',
      nationalId: '1011223344',
      groupId: 'g1',
      groupName: 'مجموعة 1',
      year: 2026,
      monthsLabel: 'يناير',
      allocatedMonthIndices: [0],
      dueAmount: 10000,
      amount: 10000,
      remainingAmount: 0,
      paymentMethod: 'تحويل بنكي',
      date: '2026-01-01',
      status: 'مسدد',
      notes: '',
    },
  ];

  const expenses: Expense[] = [
    {
      id: 'exp-dup',
      operationNumber: 'EXP-2026-10',
      year: 2026,
      title: 'مصروف مكرر في الدفتر',
      reason: 'تشغيل',
      category: 'تشغيل وإدارة',
      amount: 400,
      balanceBefore: 10000,
      balanceAfter: 9600,
      date: '2026-01-10',
      recordedBy: 'المدير',
      notes: '',
    },
    {
      id: 'exp-edited',
      operationNumber: 'EXP-2026-11',
      year: 2026,
      title: 'مصروف تم تعديل مبلغه',
      reason: 'صيانة',
      category: 'صيانة ومرافق',
      amount: 700,
      balanceBefore: 9600,
      balanceAfter: 8900,
      date: '2026-01-12',
      recordedBy: 'المدير',
      notes: '',
    },
  ];

  const marriageAids: MarriageAid[] = [
    {
      id: 'ma-pending',
      memberId: 'm1',
      memberName: 'عضو 1',
      nationalId: '1011223344',
      birthDate: '1998-01-01',
      amount: 5000,
      disbursedAmount: 0,
      remainingAmount: 5000,
      dueDate: '2026-02-01',
      disbursementDate: '—',
      eligibilityStatus: 'مؤهل',
      status: 'معتمدة ولم تصرف',
      notes: '',
    },
    {
      id: 'ma-partial',
      memberId: 'm2',
      memberName: 'عضو 2',
      nationalId: '1022334455',
      birthDate: '1997-01-01',
      amount: 4000,
      disbursedAmount: 1500,
      remainingAmount: 2500,
      dueDate: '2026-02-05',
      disbursementDate: '2026-02-06',
      eligibilityStatus: 'مؤهل',
      status: 'صُرفت جزئياً',
      notes: '',
    },
  ];

  const disbursements: MarriageAidDisbursement[] = [
    {
      id: 'mad-1',
      voucherNumber: 'MAD-2026-00001',
      aidId: 'ma-partial',
      memberId: 'm2',
      memberNameSnapshot: 'عضو 2',
      amount: 1500,
      amountHalalas: 150000,
      disbursementDate: '2026-02-06',
      paymentMethod: 'تحويل بنكي',
      notes: '',
      entryType: 'disbursement',
      isReversed: false,
      idempotencyKey: 'k-mad-1',
    },
  ];

  const cashTransactions: CashTransaction[] = [
    {
      id: 'tx-p1',
      direction: 'income',
      category: 'subscription',
      amount: 10000,
      amountHalalas: 1000000,
      date: '2026-01-01',
      year: 2026,
      sourceType: 'subscription',
      sourceId: 'p1',
      idempotencyKey: 'cash_p1',
      createdAt: '2026-01-01',
    },
    {
      id: 'tx-dup-1',
      direction: 'expense',
      category: 'general_expense',
      amount: 400,
      amountHalalas: 40000,
      date: '2026-01-10',
      year: 2026,
      sourceType: 'general_expense',
      sourceId: 'exp-dup',
      idempotencyKey: 'expense_exp-dup',
      createdAt: '2026-01-10',
    },
    {
      id: 'tx-dup-2',
      direction: 'expense',
      category: 'general_expense',
      amount: 400,
      amountHalalas: 40000,
      date: '2026-01-10',
      year: 2026,
      sourceType: 'general_expense',
      sourceId: 'exp-dup',
      idempotencyKey: 'expense_exp-dup_2',
      createdAt: '2026-01-10',
    },
    {
      id: 'tx-edit-old',
      direction: 'expense',
      category: 'general_expense',
      amount: 500,
      amountHalalas: 50000,
      date: '2026-01-12',
      year: 2026,
      sourceType: 'general_expense',
      sourceId: 'exp-edited',
      idempotencyKey: 'expense_exp-edited',
      createdAt: '2026-01-12',
    },
    {
      id: 'tx-mad-1',
      direction: 'expense',
      category: 'marriage_aid',
      amount: 1500,
      amountHalalas: 150000,
      date: '2026-02-06',
      year: 2026,
      sourceType: 'marriage_aid',
      sourceId: 'mad-1',
      idempotencyKey: 'cash_mad_1',
      createdAt: '2026-02-06',
    },
  ];

  const report = buildFinancialReconciliationReport({
    payments,
    expenses,
    cashTransactions,
    marriageAids,
    marriageAidDisbursements: disbursements,
    yearConfigs: YEARS,
    selectedYear: 2026,
  });

  // Only 1500 actual disbursed marriage aid deducted; approved-undisbursed 5000 + remaining 2500 NOT deducted
  assert.equal(report.marriageAidAudit.actualDisbursedFromVouchers, 1500);
  assert.equal(report.marriageAidAudit.undisbursedRemainingAmount, 7500);
  assert.equal(report.expectedReconciledBalance, 10000 - (400 + 700) - 1500); // 7400
  assert.equal(report.expensesAudit.duplicateExpenseCashTxs.length, 1);
  assert.equal(report.expensesAudit.amountMismatchedExpenses.length, 1);
  assert.equal(
    report.proposedActions.some((a) => a.actionType === 'REVERSE_DUPLICATE_CASH_TX'),
    true
  );
  assert.equal(
    report.proposedActions.some((a) => a.actionType === 'SYNC_EXPENSE_AMOUNT_ADJUSTMENT'),
    true
  );
});

test('3. Healthy fully-synced ledger reports zero variances and zero proposed actions', () => {
  const report = buildFinancialReconciliationReport({
    payments: [
      {
        id: 'p1',
        receiptNumber: 'REC-1',
        memberId: 'm1',
        memberName: 'عضو',
        nationalId: '101',
        groupId: 'g1',
        groupName: 'م1',
        year: 2026,
        monthsLabel: 'يناير',
        allocatedMonthIndices: [0],
        dueAmount: 2000,
        amount: 2000,
        remainingAmount: 0,
        paymentMethod: 'نقدي',
        date: '2026-01-05',
        status: 'مسدد',
        notes: '',
      },
    ],
    expenses: [
      {
        id: 'e1',
        operationNumber: 'EXP-1',
        year: 2026,
        title: 'مصروف',
        reason: 'تشغيل',
        category: 'تشغيل وإدارة',
        amount: 300,
        balanceBefore: 2000,
        balanceAfter: 1700,
        date: '2026-01-06',
        recordedBy: 'المدير',
        notes: '',
        cashTransactionId: 'tx-e1',
      },
    ],
    cashTransactions: [
      {
        id: 'tx-p1',
        direction: 'income',
        category: 'subscription',
        amount: 2000,
        amountHalalas: 200000,
        date: '2026-01-05',
        year: 2026,
        sourceType: 'subscription',
        sourceId: 'p1',
        idempotencyKey: 'p1',
        createdAt: '2026-01-05',
      },
      {
        id: 'tx-e1',
        direction: 'expense',
        category: 'general_expense',
        amount: 300,
        amountHalalas: 30000,
        date: '2026-01-06',
        year: 2026,
        sourceType: 'general_expense',
        sourceId: 'e1',
        idempotencyKey: 'expense_e1',
        createdAt: '2026-01-06',
      },
    ],
    marriageAids: [],
    marriageAidDisbursements: [],
    yearConfigs: YEARS,
    selectedYear: 2026,
  });

  assert.equal(report.isHealthyAndSynced, true);
  assert.equal(report.expectedReconciledBalance, 1700);
  assert.equal(report.proposedActions.length, 0);
});
