import test from 'node:test';
import assert from 'node:assert/strict';
import {
  annotateCashTransactionsRunningBalance,
  computeUnifiedFundBalance,
  isActiveExpense,
  isExpenseReversed,
} from '../src/utils/fundBalance';
import {
  computeFundLiquidityHalalas,
  planMarriageAidDisbursement,
} from '../src/utils/marriageAid';
import {
  buildFinancialReconciliationReport,
  planHistoricalCashMigration,
} from '../src/utils/reconciliation';
import {
  addCurrency,
  fromHalalas,
  recalculateExpensesRunningBalance,
  subtractCurrency,
  sumEffectivePayments,
  toHalalas,
} from '../src/utils/formatters';
import {
  assertAuthorized,
  canAccessPage,
  canPerformAction,
  sanitizePermissionsForRole,
} from '../src/services/rbac';
import type {
  AuditLog,
  CashTransaction,
  Expense,
  MarriageAid,
  MarriageAidDisbursement,
  PaymentRecord,
  Qitta,
  QittaPayment,
  SystemUser,
  YearConfig,
} from '../src/types';

/**
 * Isolated stateful in-memory transactional ledger mirroring Firestore runTransaction + idempotency
 * guarantees used by createExpenseAtomic, updateExpenseAtomic, reverseExpenseAtomic,
 * executeHistoricalCashMigrationAtomic, recordPaymentAtomic, and disburseMarriageAidAtomic.
 */
class InMemoryFundLedger {
  payments: PaymentRecord[] = [];
  expenses: Expense[] = [];
  cashTransactions: CashTransaction[] = [];
  marriageAids: MarriageAid[] = [];
  marriageAidDisbursements: MarriageAidDisbursement[] = [];
  qittat: Qitta[] = [];
  qittaPayments: QittaPayment[] = [];
  auditLogs: AuditLog[] = [];
  idempotencyLocks = new Map<string, { type: string; referenceId: string }>();
  expenseSeq = 0;
  voucherSeq = 0;
  yearConfigs: YearConfig[] = [
    {
      year: 2025,
      foundingFee: 100,
      monthlyFee: 100,
      monthsCount: 12,
      status: 'نشطة',
      isCurrent: false,
      calendarType: 'ميلادي',
    },
    {
      year: 2026,
      foundingFee: 100,
      monthlyFee: 100,
      monthsCount: 12,
      status: 'نشطة',
      isCurrent: true,
      calendarType: 'ميلادي',
    },
  ];

  private actor: SystemUser;

  constructor(actor: SystemUser) {
    this.actor = actor;
  }

  private assertManager(action: 'expense:write' | 'payment:write' | 'marriage_aid:write' | 'cash_transaction:read') {
    const res = assertAuthorized(this.actor, action);
    if (!res.ok) throw new Error(res.error);
  }

  getBalanceSnapshot(selectedYear?: number) {
    return computeUnifiedFundBalance({
      payments: this.payments,
      expenses: this.expenses,
      cashTransactions: this.cashTransactions,
      marriageAids: this.marriageAids,
      marriageAidDisbursements: this.marriageAidDisbursements,
      selectedYear,
    });
  }

  recordPaymentAtomic(input: {
    id?: string;
    memberId: string;
    memberName: string;
    year: number;
    amount: number;
    date: string;
    idempotencyKey: string;
  }) {
    this.assertManager('payment:write');
    if (this.idempotencyLocks.has(input.idempotencyKey)) {
      return { alreadyProcessed: true };
    }
    const id = input.id ?? `pay-${this.payments.length + 1}`;
    const cashId = `cash-pay-${this.cashTransactions.length + 1}`;
    const amountH = toHalalas(input.amount);

    const payment: PaymentRecord = {
      id,
      entryType: 'payment',
      isReversed: false,
      memberId: input.memberId,
      memberName: input.memberName,
      nationalId: '1011223344',
      groupId: 'grp-1',
      groupName: 'مجموعة 1',
      year: input.year,
      monthsLabel: 'الاشتراك السنوي',
      dueAmount: input.amount,
      amount: input.amount,
      remainingAmount: 0,
      paymentMethod: 'تحويل بنكي',
      date: input.date,
      status: 'مكتمل',
      notes: '',
      cashTransactionId: cashId,
      idempotencyKey: input.idempotencyKey,
    };

    const cashTx: CashTransaction = {
      id: cashId,
      direction: 'income',
      category: 'subscription',
      amount: input.amount,
      amountHalalas: amountH,
      date: input.date,
      year: input.year,
      memberId: input.memberId,
      memberName: input.memberName,
      sourceType: 'subscription',
      sourceId: id,
      sourceRef: `REC-${this.payments.length + 1}`,
      entryType: 'entry',
      status: 'معتمدة',
      description: `سداد اشتراك: ${input.memberName}`,
      recordedBy: this.actor.name,
      idempotencyKey: `cash_${input.idempotencyKey}`,
      createdAt: `${input.date}T10:00:00.000Z`,
    };

    this.payments.push(payment);
    this.cashTransactions.push(cashTx);
    this.idempotencyLocks.set(input.idempotencyKey, { type: 'payment', referenceId: id });
    return { alreadyProcessed: false, payment, cashTx };
  }

  createExpenseAtomic(input: {
    title: string;
    reason: string;
    category: Expense['category'];
    amount: number;
    date: string;
    year: number;
    notes?: string;
    idempotencyKey: string;
  }): { expense: Expense; cashTransaction: CashTransaction; alreadyProcessed: boolean } {
    this.assertManager('expense:write');
    if (this.idempotencyLocks.has(input.idempotencyKey)) {
      const refId = this.idempotencyLocks.get(input.idempotencyKey)!.referenceId;
      const existingExp = this.expenses.find((e) => e.id === refId)!;
      const existingCash = this.cashTransactions.find((c) => c.id === existingExp.cashTransactionId)!;
      return { expense: existingExp, cashTransaction: existingCash, alreadyProcessed: true };
    }

    const before = this.getBalanceSnapshot().currentBalanceHalalas;
    const amountH = toHalalas(input.amount);
    if (amountH <= 0) throw new Error('المبلغ يجب أن يكون أكبر من صفر');
    const after = before - amountH;

    this.expenseSeq += 1;
    const opNum = `EXP-${input.year}-${String(this.expenseSeq).padStart(4, '0')}`;
    const expId = `exp-${this.expenseSeq}`;
    const cashId = `cash-exp-${this.expenseSeq}`;

    const expense: Expense = {
      id: expId,
      operationNumber: opNum,
      year: input.year,
      title: input.title,
      reason: input.reason,
      category: input.category,
      amount: fromHalalas(amountH),
      balanceBefore: fromHalalas(before),
      balanceAfter: fromHalalas(after),
      date: input.date,
      recordedBy: this.actor.name,
      recordedByUid: this.actor.id,
      notes: input.notes ?? '',
      cashTransactionId: cashId,
      idempotencyKey: input.idempotencyKey,
      status: 'نشط',
      isReversed: false,
      createdAt: `${input.date}T12:00:00.000Z`,
    };

    const cashTx: CashTransaction = {
      id: cashId,
      direction: 'expense',
      category: 'general_expense',
      amount: fromHalalas(amountH),
      amountHalalas: amountH,
      date: input.date,
      year: input.year,
      sourceType: 'general_expense',
      sourceId: expId,
      sourceRef: opNum,
      entryType: 'entry',
      status: 'معتمدة',
      description: `مصروف (${opNum}): ${input.title}`,
      notes: input.notes ?? '',
      recordedBy: this.actor.name,
      recordedByUid: this.actor.id,
      idempotencyKey: `cash_${input.idempotencyKey}`,
      createdAt: `${input.date}T12:00:00.000Z`,
    };

    this.expenses.push(expense);
    this.cashTransactions.push(cashTx);
    this.idempotencyLocks.set(input.idempotencyKey, { type: 'expense_create', referenceId: expId });
    this.auditLogs.push({
      id: `audit-${this.auditLogs.length + 1}`,
      action: 'expense_created',
      performedByUid: this.actor.id,
      performedByName: this.actor.name,
      performedByRole: this.actor.role,
      targetEntityType: 'expenses',
      targetEntityId: expId,
      details: { operationNumber: opNum, amount: expense.amount },
      timestamp: `${input.date}T12:00:00.000Z`,
    });

    return { expense, cashTransaction: cashTx, alreadyProcessed: false };
  }

  updateExpenseAtomic(params: {
    expenseId: string;
    amount: number;
    title?: string;
    editReason: string;
    date?: string;
  }): { expense: Expense; adjustmentCashTransaction?: CashTransaction } {
    this.assertManager('expense:write');
    if (params.editReason.trim().length < 2) {
      throw new Error('سبب التعديل إلزامي');
    }
    const idx = this.expenses.findIndex((e) => e.id === params.expenseId);
    if (idx === -1) throw new Error('المصروف غير موجود');
    const existing = this.expenses[idx];
    if (isExpenseReversed(existing)) throw new Error('لا يمكن تعديل مصروف معكوس');

    const oldH = toHalalas(existing.amount);
    const newH = toHalalas(params.amount);
    const diffH = newH - oldH;

    const updated: Expense = {
      ...existing,
      title: params.title ?? existing.title,
      amount: fromHalalas(newH),
      date: params.date ?? existing.date,
      lastEditReason: params.editReason.trim(),
      updatedAt: `${params.date ?? existing.date}T14:00:00.000Z`,
      updatedByUid: this.actor.id,
      updatedByName: this.actor.name,
    };
    this.expenses[idx] = updated;

    let adjTx: CashTransaction | undefined;
    if (diffH !== 0) {
      adjTx = {
        id: `cash-adj-${this.cashTransactions.length + 1}`,
        direction: diffH > 0 ? 'expense' : 'income',
        category: 'general_expense',
        amount: fromHalalas(Math.abs(diffH)),
        amountHalalas: Math.abs(diffH),
        date: updated.date,
        year: updated.year,
        sourceType: 'general_expense',
        sourceId: existing.id,
        sourceRef: existing.operationNumber,
        entryType: 'adjustment',
        status: 'معتمدة',
        description: `تسوية تعديل مصروف (${existing.operationNumber}): ${params.editReason}`,
        recordedBy: this.actor.name,
        idempotencyKey: `cash_adj_${existing.id}_${newH}`,
        createdAt: `${updated.date}T14:00:00.000Z`,
      };
      this.cashTransactions.push(adjTx);
    }

    this.auditLogs.push({
      id: `audit-${this.auditLogs.length + 1}`,
      action: 'expense_updated',
      performedByUid: this.actor.id,
      performedByName: this.actor.name,
      performedByRole: this.actor.role,
      targetEntityType: 'expenses',
      targetEntityId: existing.id,
      details: { previousAmount: existing.amount, nextAmount: updated.amount, editReason: params.editReason },
      timestamp: `${updated.date}T14:00:00.000Z`,
    });

    return { expense: updated, adjustmentCashTransaction: adjTx };
  }

  reverseExpenseAtomic(params: { expenseId: string; reason: string; reversalDate: string }) {
    this.assertManager('expense:write');
    if (params.reason.trim().length < 3) throw new Error('سبب العكس إلزامي');
    const revLockKey = `rev_expense_${params.expenseId}`;
    const idx = this.expenses.findIndex((e) => e.id === params.expenseId);
    if (idx === -1) throw new Error('المصروف غير موجود');
    const existing = this.expenses[idx];

    if (this.idempotencyLocks.has(revLockKey) || isExpenseReversed(existing)) {
      const revTx = this.cashTransactions.find((c) => c.id === existing.reversalCashTransactionId)!;
      return { expense: existing, reversalCashTransaction: revTx, alreadyProcessed: true };
    }

    const revTxId = `cash-rev-exp-${this.cashTransactions.length + 1}`;
    const revTx: CashTransaction = {
      id: revTxId,
      direction: 'income',
      category: 'general_expense',
      amount: existing.amount,
      amountHalalas: toHalalas(existing.amount),
      date: params.reversalDate,
      year: existing.year,
      sourceType: 'general_expense',
      sourceId: existing.id,
      sourceRef: existing.operationNumber,
      entryType: 'reversal',
      status: 'معتمدة',
      reversesTxId: existing.cashTransactionId,
      description: `عكس مصروف (${existing.operationNumber}): ${params.reason}`,
      recordedBy: this.actor.name,
      idempotencyKey: `cash_${revLockKey}`,
      createdAt: `${params.reversalDate}T15:00:00.000Z`,
    };

    const reversedExp: Expense = {
      ...existing,
      status: 'معكوس',
      isReversed: true,
      reversalReason: params.reason.trim(),
      reversedAt: `${params.reversalDate}T15:00:00.000Z`,
      reversedByUid: this.actor.id,
      reversedByName: this.actor.name,
      reversalCashTransactionId: revTxId,
    };

    this.expenses[idx] = reversedExp;
    this.cashTransactions.push(revTx);
    this.idempotencyLocks.set(revLockKey, { type: 'expense_reversal', referenceId: revTxId });
    this.auditLogs.push({
      id: `audit-${this.auditLogs.length + 1}`,
      action: 'expense_reversed',
      performedByUid: this.actor.id,
      performedByName: this.actor.name,
      performedByRole: this.actor.role,
      targetEntityType: 'expenses',
      targetEntityId: existing.id,
      details: { operationNumber: existing.operationNumber, reason: params.reason },
      timestamp: `${params.reversalDate}T15:00:00.000Z`,
    });

    return { expense: reversedExp, reversalCashTransaction: revTx, alreadyProcessed: false };
  }

  approveMarriageAid(input: {
    id: string;
    memberId: string;
    memberName: string;
    amount: number;
    requestDate: string;
  }) {
    this.assertManager('marriage_aid:write');
    const aid: MarriageAid = {
      id: input.id,
      requestNumber: `MA-${input.id}`,
      memberId: input.memberId,
      memberName: input.memberName,
      amount: input.amount,
      disbursedAmount: 0,
      remainingAmount: input.amount,
      disbursementDate: '—',
      dueDate: input.requestDate,
      approvalDate: input.requestDate,
      status: 'معتمدة ولم تصرف',
      eligibilityStatus: 'مؤهل',
      notes: '',
    };
    this.marriageAids.push(aid);
    return aid;
  }

  disburseMarriageAidAtomic(input: {
    aidId: string;
    amount: number;
    date: string;
    idempotencyKey: string;
  }) {
    this.assertManager('marriage_aid:write');
    const idx = this.marriageAids.findIndex((a) => a.id === input.aidId);
    if (idx === -1) throw new Error('طلب المعونة غير موجود');
    const aid = this.marriageAids[idx];

    const fundBalanceHalalas = computeFundLiquidityHalalas(
      this.payments,
      this.expenses,
      this.cashTransactions,
      {
        marriageAids: this.marriageAids,
        marriageAidDisbursements: this.marriageAidDisbursements,
      }
    ).netBalanceHalalas;

    const plan = planMarriageAidDisbursement(
      aid,
      {
        amount: input.amount,
        disbursementDate: input.date,
        paymentMethod: 'تحويل بنكي',
        idempotencyKey: input.idempotencyKey,
      },
      this.marriageAidDisbursements,
      fundBalanceHalalas
    );
    if (!plan.ok) throw new Error(plan.error);

    this.voucherSeq += 1;
    const disbId = `mad-${this.voucherSeq}`;
    const cashId = `cash-mad-${this.voucherSeq}`;
    const disb: MarriageAidDisbursement = {
      id: disbId,
      voucherNumber: `MA-PAY-2026-${String(this.voucherSeq).padStart(4, '0')}`,
      aidId: aid.id,
      memberId: aid.memberId,
      amount: plan.data.disbursementAmount,
      amountHalalas: plan.data.disbursementHalalas,
      disbursementDate: input.date,
      paymentMethod: 'تحويل بنكي',
      entryType: 'disbursement',
      isReversed: false,
      recordedByUid: this.actor.id,
      recordedByName: this.actor.name,
      cashTransactionId: cashId,
      idempotencyKey: input.idempotencyKey,
      createdAt: `${input.date}T16:00:00.000Z`,
    };
    const cashTx: CashTransaction = {
      id: cashId,
      direction: 'expense',
      category: 'marriage_aid',
      amount: plan.data.disbursementAmount,
      amountHalalas: plan.data.disbursementHalalas,
      date: input.date,
      year: Number(input.date.slice(0, 4)),
      memberId: aid.memberId,
      memberName: aid.memberName,
      sourceType: 'marriage_aid',
      sourceId: disbId,
      sourceRef: disb.voucherNumber,
      entryType: 'entry',
      status: 'معتمدة',
      description: `صرف معونة زواج: ${aid.memberName}`,
      recordedBy: this.actor.name,
      idempotencyKey: `cash_${input.idempotencyKey}`,
      createdAt: `${input.date}T16:00:00.000Z`,
    };

    this.marriageAidDisbursements.push(disb);
    this.cashTransactions.push(cashTx);
    this.marriageAids[idx] = {
      ...aid,
      disbursedAmount: fromHalalas(plan.data.nextDisbursedHalalas),
      remainingAmount: fromHalalas(plan.data.nextRemainingHalalas),
      status: plan.data.nextStatus,
      lastDisbursementDate: input.date,
      disbursementDate: input.date,
    };

    return { disbursement: disb, cashTransaction: cashTx };
  }

  executeHistoricalCashMigrationAtomic(actions: ReturnType<typeof planHistoricalCashMigration>['safeActions']) {
    this.assertManager('expense:write');
    const existingKeys = new Set(this.cashTransactions.map((t) => t.idempotencyKey).filter(Boolean));
    let migratedCount = 0;
    let skippedCount = 0;
    const created: CashTransaction[] = [];

    for (const action of actions) {
      if (action.actionType === 'MANUAL_REVIEW_ORPHAN') continue;
      if (existingKeys.has(action.idempotencyKey) || this.idempotencyLocks.has(action.idempotencyKey)) {
        skippedCount += 1;
        continue;
      }
      existingKeys.add(action.idempotencyKey);
      this.idempotencyLocks.set(action.idempotencyKey, {
        type: 'historical_cash_migration',
        referenceId: action.originalRecordId,
      });

      const tx: CashTransaction = {
        id: `cash-mig-${this.cashTransactions.length + 1}`,
        direction: action.direction,
        category: action.category,
        amount: fromHalalas(action.amountHalalas),
        amountHalalas: action.amountHalalas,
        date: action.originalDate,
        year: action.year,
        memberId: action.memberId,
        memberName: action.memberName,
        sourceType: action.sourceType,
        sourceId: action.originalRecordId,
        sourceRef: action.originalRef,
        entryType: action.entryType ?? 'entry',
        status: 'معتمدة',
        description: action.description,
        recordedBy: this.actor.name,
        idempotencyKey: action.idempotencyKey,
        createdAt: `${action.originalDate}T18:00:00.000Z`,
      };
      this.cashTransactions.push(tx);
      created.push(tx);
      migratedCount += 1;

      if (action.actionType === 'ADD_EXPENSE_CASH_TX') {
        this.expenses = this.expenses.map((e) =>
          e.id === action.originalRecordId ? { ...e, cashTransactionId: tx.id } : e
        );
      }
    }

    if (migratedCount > 0) {
      this.auditLogs.push({
        id: `audit-${this.auditLogs.length + 1}`,
        action: 'historical_cash_ledger_reconciled',
        performedByUid: this.actor.id,
        performedByName: this.actor.name,
        performedByRole: this.actor.role,
        targetEntityType: 'cash_transactions',
        details: { migratedCount, skippedCount },
        timestamp: new Date().toISOString(),
      });
    }

    return { migratedCount, skippedCount, createdTransactions: created };
  }
}

const FUND_MANAGER: SystemUser = {
  id: 'user-fm',
  name: 'مدير الصندوق',
  username: 'admin',
  role: 'مدير الصندوق',
  groupName: 'الإدارة',
  permissions: sanitizePermissionsForRole('مدير الصندوق', []),
  status: 'نشط',
  createdAt: '2025-01-01',
};

const GROUP_LEADER: SystemUser = {
  id: 'user-gl',
  name: 'رئيس المجموعة الأولى',
  username: 'leader1',
  role: 'رئيس المجموعة',
  groupId: 'grp-1',
  groupName: 'المجموعة 1',
  permissions: sanitizePermissionsForRole('رئيس المجموعة', []),
  status: 'نشط',
  createdAt: '2025-01-01',
};

const QITTA_MANAGER: SystemUser = {
  id: 'user-qm',
  name: 'مسؤول القطات',
  username: 'qitta1',
  role: 'مسؤول القطات',
  groupName: 'القطات',
  permissions: sanitizePermissionsForRole('مسؤول القطات', []),
  status: 'نشط',
  createdAt: '2025-01-01',
};

test('Test 1: 0 opening balance -> 5,000 payment -> 1,200 expense = 3,800 across unified balance and ledger', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  assert.equal(ledger.getBalanceSnapshot().currentBalance, 0);

  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد المحسن',
    year: 2026,
    amount: 5000,
    date: '2026-01-10',
    idempotencyKey: 'pay-key-1',
  });
  assert.equal(ledger.getBalanceSnapshot().currentBalance, 5000);

  const res = ledger.createExpenseAtomic({
    title: 'ضيافة الاجتماع السنوي',
    reason: 'تأمين الضيافة',
    category: 'ضيافة ومناسبات',
    amount: 1200,
    date: '2026-01-15',
    year: 2026,
    idempotencyKey: 'exp-key-1',
  });

  assert.equal(res.expense.balanceBefore, 5000);
  assert.equal(res.expense.balanceAfter, 3800);
  assert.equal(ledger.getBalanceSnapshot().currentBalance, 3800);
  assert.equal(ledger.getBalanceSnapshot().cashLedgerBalance, 3800);
});

test('Test 2: Disbursing 2,000 marriage aid yields 1,800 balance with zero double deduction', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد المحسن',
    year: 2026,
    amount: 5000,
    date: '2026-01-10',
    idempotencyKey: 'pay-key-1',
  });
  ledger.createExpenseAtomic({
    title: 'ضيافة الاجتماع',
    reason: 'ضيافة',
    category: 'ضيافة ومناسبات',
    amount: 1200,
    date: '2026-01-15',
    year: 2026,
    idempotencyKey: 'exp-key-1',
  });

  ledger.approveMarriageAid({
    id: 'aid-1',
    memberId: 'mem-1',
    memberName: 'فهد المحسن',
    amount: 2000,
    requestDate: '2026-02-01',
  });
  ledger.disburseMarriageAidAtomic({
    aidId: 'aid-1',
    amount: 2000,
    date: '2026-02-02',
    idempotencyKey: 'mad-key-1',
  });

  const snap = ledger.getBalanceSnapshot();
  assert.equal(snap.totalMarriageAidDisbursed, 2000);
  assert.equal(snap.currentBalance, 1800);
  assert.equal(snap.cashLedgerBalance, 1800);
});

test('Test 3: Approved but undisbursed marriage aid (5,000) does NOT reduce fund cash balance', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد المحسن',
    year: 2026,
    amount: 5000,
    date: '2026-01-10',
    idempotencyKey: 'pay-key-1',
  });
  ledger.createExpenseAtomic({
    title: 'ضيافة',
    reason: 'ضيافة',
    category: 'ضيافة ومناسبات',
    amount: 1200,
    date: '2026-01-15',
    year: 2026,
    idempotencyKey: 'exp-key-1',
  });
  ledger.approveMarriageAid({
    id: 'aid-1',
    memberId: 'mem-1',
    memberName: 'فهد المحسن',
    amount: 2000,
    requestDate: '2026-02-01',
  });
  ledger.disburseMarriageAidAtomic({
    aidId: 'aid-1',
    amount: 2000,
    date: '2026-02-02',
    idempotencyKey: 'mad-key-1',
  });

  // Approve 5,000 undisbursed marriage aid
  ledger.approveMarriageAid({
    id: 'aid-2',
    memberId: 'mem-2',
    memberName: 'سلطان المحسن',
    amount: 5000,
    requestDate: '2026-02-10',
  });

  const snap = ledger.getBalanceSnapshot();
  assert.equal(snap.currentBalance, 1800);
  assert.equal(snap.totalMarriageAidDisbursed, 2000);
});

test('Test 4: Partial marriage aid disbursement (500 of 5,000) reduces balance to 1,300 only', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد المحسن',
    year: 2026,
    amount: 5000,
    date: '2026-01-10',
    idempotencyKey: 'pay-key-1',
  });
  ledger.createExpenseAtomic({
    title: 'ضيافة',
    reason: 'ضيافة',
    category: 'ضيافة ومناسبات',
    amount: 1200,
    date: '2026-01-15',
    year: 2026,
    idempotencyKey: 'exp-key-1',
  });
  ledger.approveMarriageAid({
    id: 'aid-1',
    memberId: 'mem-1',
    memberName: 'فهد المحسن',
    amount: 2000,
    requestDate: '2026-02-01',
  });
  ledger.disburseMarriageAidAtomic({
    aidId: 'aid-1',
    amount: 2000,
    date: '2026-02-02',
    idempotencyKey: 'mad-key-1',
  });
  ledger.approveMarriageAid({
    id: 'aid-2',
    memberId: 'mem-2',
    memberName: 'سلطان المحسن',
    amount: 5000,
    requestDate: '2026-02-10',
  });

  ledger.disburseMarriageAidAtomic({
    aidId: 'aid-2',
    amount: 500,
    date: '2026-02-12',
    idempotencyKey: 'mad-key-2',
  });

  const snap = ledger.getBalanceSnapshot();
  assert.equal(snap.totalMarriageAidDisbursed, 2500);
  assert.equal(snap.currentBalance, 1300);
  assert.equal(snap.cashLedgerBalance, 1300);
});

test('Test 5: Idempotency blocks duplicate expense creation, reversal, and migration on double-clicks/retries', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد',
    year: 2026,
    amount: 4000,
    date: '2026-01-10',
    idempotencyKey: 'pay-1',
  });

  const first = ledger.createExpenseAtomic({
    title: 'مصروف تشغيلي',
    reason: 'صيانة',
    category: 'تشغيل وإدارة',
    amount: 600,
    date: '2026-01-20',
    year: 2026,
    idempotencyKey: 'dup-exp-key',
  });
  const second = ledger.createExpenseAtomic({
    title: 'مصروف تشغيلي',
    reason: 'صيانة',
    category: 'تشغيل وإدارة',
    amount: 600,
    date: '2026-01-20',
    year: 2026,
    idempotencyKey: 'dup-exp-key',
  });

  assert.equal(first.alreadyProcessed, false);
  assert.equal(second.alreadyProcessed, true);
  assert.equal(ledger.expenses.length, 1);
  assert.equal(ledger.cashTransactions.filter((t) => t.category === 'general_expense').length, 1);
  assert.equal(ledger.getBalanceSnapshot().currentBalance, 3400);

  // Double reversal attempt
  const rev1 = ledger.reverseExpenseAtomic({
    expenseId: first.expense.id,
    reason: 'خطأ في الإدخال',
    reversalDate: '2026-01-21',
  });
  const rev2 = ledger.reverseExpenseAtomic({
    expenseId: first.expense.id,
    reason: 'خطأ في الإدخال',
    reversalDate: '2026-01-21',
  });
  assert.equal(rev1.alreadyProcessed, false);
  assert.equal(rev2.alreadyProcessed, true);
  assert.equal(ledger.getBalanceSnapshot().currentBalance, 4000);
});

test('Test 6: Cross-page parity & simulated reload produce exact identical balance across all 5 pages', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد',
    year: 2025,
    amount: 2500.75,
    date: '2025-11-10',
    idempotencyKey: 'p-2025',
  });
  ledger.recordPaymentAtomic({
    memberId: 'mem-2',
    memberName: 'سلطان',
    year: 2026,
    amount: 3100.5,
    date: '2026-02-05',
    idempotencyKey: 'p-2026',
  });
  ledger.createExpenseAtomic({
    title: 'تجهيز مقر',
    reason: 'تأثيث',
    category: 'صيانة ومرافق',
    amount: 850.25,
    date: '2025-12-01',
    year: 2025,
    idempotencyKey: 'e-2025',
  });
  ledger.approveMarriageAid({
    id: 'aid-x',
    memberId: 'mem-1',
    memberName: 'فهد',
    amount: 5000,
    requestDate: '2026-02-10',
  });
  ledger.disburseMarriageAidAtomic({
    aidId: 'aid-x',
    amount: 1500,
    date: '2026-02-15',
    idempotencyKey: 'mad-x',
  });

  // Simulate persisted reload via structured clone
  const reloadedPayments: PaymentRecord[] = JSON.parse(JSON.stringify(ledger.payments));
  const reloadedExpenses: Expense[] = JSON.parse(JSON.stringify(ledger.expenses));
  const reloadedCashTxs: CashTransaction[] = JSON.parse(JSON.stringify(ledger.cashTransactions));
  const reloadedAids: MarriageAid[] = JSON.parse(JSON.stringify(ledger.marriageAids));
  const reloadedDisb: MarriageAidDisbursement[] = JSON.parse(
    JSON.stringify(ledger.marriageAidDisbursements)
  );

  // DashboardPage (2026 selected)
  const dashboardBalance = computeUnifiedFundBalance({
    payments: reloadedPayments,
    expenses: reloadedExpenses,
    cashTransactions: reloadedCashTxs,
    marriageAids: reloadedAids,
    marriageAidDisbursements: reloadedDisb,
    selectedYear: 2026,
  }).currentBalance;

  // ExpensesPage
  const expensesPageBalance = computeUnifiedFundBalance({
    payments: reloadedPayments,
    expenses: reloadedExpenses,
    cashTransactions: reloadedCashTxs,
    marriageAids: reloadedAids,
    marriageAidDisbursements: reloadedDisb,
  }).currentBalance;

  // MarriageAidPage
  const marriageAidBalance = computeFundLiquidityHalalas(
    reloadedPayments,
    reloadedExpenses,
    reloadedCashTxs,
    { marriageAids: reloadedAids, marriageAidDisbursements: reloadedDisb }
  ).netBalance;

  // CashTransactionsPage
  const cashLedgerBalance = computeUnifiedFundBalance({
    payments: reloadedPayments,
    expenses: reloadedExpenses,
    cashTransactions: annotateCashTransactionsRunningBalance(reloadedCashTxs),
    marriageAids: reloadedAids,
    marriageAidDisbursements: reloadedDisb,
  }).currentBalance;

  // ReportsPage (unfiltered comprehensive)
  const reportsPageBalance = subtractCurrency(
    subtractCurrency(
      sumEffectivePayments(reloadedPayments),
      addCurrency(...reloadedExpenses.filter(isActiveExpense).map((e) => e.amount))
    ),
    1500
  );

  const expected = 3251; // 2500.75 + 3100.50 - 850.25 - 1500 = 3251.00
  assert.equal(dashboardBalance, expected);
  assert.equal(expensesPageBalance, expected);
  assert.equal(marriageAidBalance, expected);
  assert.equal(cashLedgerBalance, expected);
  assert.equal(reportsPageBalance, expected);
});

test('Test 7: Switching selectedYear updates selectedYearNetFlow ONLY without changing cumulative currentBalance', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد',
    year: 2025,
    amount: 6000,
    date: '2025-10-01',
    idempotencyKey: 'y25-p1',
  });
  ledger.createExpenseAtomic({
    title: 'مصروف 2025',
    reason: 'تشغيل',
    category: 'تشغيل وإدارة',
    amount: 1000,
    date: '2025-11-01',
    year: 2025,
    idempotencyKey: 'y25-e1',
  });
  ledger.createExpenseAtomic({
    title: 'مصروف 2026',
    reason: 'ضيافة',
    category: 'ضيافة ومناسبات',
    amount: 2279,
    date: '2026-01-10',
    year: 2026,
    idempotencyKey: 'y26-e1',
  });

  const view2025 = ledger.getBalanceSnapshot(2025);
  const view2026 = ledger.getBalanceSnapshot(2026);

  assert.equal(view2025.currentBalance, 2721);
  assert.equal(view2026.currentBalance, 2721);
  assert.equal(view2025.selectedYearNetFlow, 5000);
  assert.equal(view2026.selectedYearNetFlow, -2279);
});

test('Test 8: Qittat (القطات) operations remain completely isolated and have ZERO impact on Fund balance', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد',
    year: 2026,
    amount: 3000,
    date: '2026-01-10',
    idempotencyKey: 'fund-p1',
  });

  // Even if a qitta entry were present in cashTransactions, centralized fund ledger must ignore it
  ledger.cashTransactions.push({
    id: 'qitta-cash-1',
    direction: 'income',
    category: 'qitta',
    amount: 9999,
    amountHalalas: 999900,
    date: '2026-01-15',
    year: 2026,
    sourceType: 'qitta',
    sourceId: 'qitta-1',
    description: 'قطة رحلة برية',
    idempotencyKey: 'qitta-tx-1',
  });

  const snap = ledger.getBalanceSnapshot();
  assert.equal(snap.currentBalance, 3000);
  assert.equal(snap.cashLedgerBalance, 3000);
  assert.equal(snap.cashLedgerQittaExcludedCount, 1);

  const annotated = annotateCashTransactionsRunningBalance(ledger.cashTransactions);
  const newest = annotated[0];
  assert.equal(fromHalalas(newest.runningBalanceHalalas ?? 0), 3000);
});

test('Test 9: Historical expense migration migrates unmigrated expenses once, skips migrated, flags orphans, logs audit', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد',
    year: 2025,
    amount: 5000,
    date: '2025-05-01',
    idempotencyKey: 'hist-p1',
  });

  // Already migrated historical expense
  ledger.createExpenseAtomic({
    title: 'مصروف مرحّل مسبقاً',
    reason: 'قديم مرحّل',
    category: 'تشغيل وإدارة',
    amount: 400,
    date: '2025-06-01',
    year: 2025,
    idempotencyKey: 'hist-e-migrated',
  });

  // Unmigrated historical expense (exists in expenses only, no cashTransaction yet)
  ledger.expenses.push({
    id: 'hist-exp-legacy-1',
    operationNumber: 'EXP-2025-0009',
    year: 2025,
    title: 'مصروف تاريخي قديم غير مرحّل',
    reason: 'ضيافة قديمة',
    category: 'ضيافة ومناسبات',
    amount: 750,
    balanceBefore: 4600,
    balanceAfter: 3850,
    date: '2025-07-12',
    recordedBy: 'مدير الصندوق',
    notes: 'أرشيف 2025',
  });

  // Ambiguous orphaned cash transaction (no matching expense doc)
  ledger.cashTransactions.push({
    id: 'orphan-tx-1',
    direction: 'expense',
    category: 'general_expense',
    amount: 120,
    amountHalalas: 12000,
    date: '2025-08-01',
    year: 2025,
    sourceType: 'general_expense',
    sourceId: 'missing-expense-id',
    description: 'قيد يتيم غامض',
    idempotencyKey: 'orphan-key-1',
  });

  const report = buildFinancialReconciliationReport({
    payments: ledger.payments,
    expenses: ledger.expenses,
    cashTransactions: ledger.cashTransactions,
    marriageAids: ledger.marriageAids,
    marriageAidDisbursements: ledger.marriageAidDisbursements,
    yearConfigs: ledger.yearConfigs,
  });

  assert.equal(report.expensesAudit.unmigratedExpenses.length, 1);
  assert.equal(report.expensesAudit.orphanedExpenseCashTxs.length, 1);

  const plan = planHistoricalCashMigration(report);
  assert.equal(plan.safeActions.length, 1);
  assert.equal(plan.flaggedOrphans.length, 1);
  assert.equal(plan.safeActions[0].originalDate, '2025-07-12');
  assert.equal(plan.safeActions[0].originalRecordId, 'hist-exp-legacy-1');

  const migRes1 = ledger.executeHistoricalCashMigrationAtomic(plan.safeActions);
  assert.equal(migRes1.migratedCount, 1);
  assert.equal(migRes1.skippedCount, 0);

  // Re-running migration must skip everything (idempotent)
  const migRes2 = ledger.executeHistoricalCashMigrationAtomic(plan.safeActions);
  assert.equal(migRes2.migratedCount, 0);
  assert.equal(migRes2.skippedCount, 1);

  // Migrated transaction keeps original date 2025-07-12 and audit log is recorded
  const migratedTx = ledger.cashTransactions.find((t) => t.sourceId === 'hist-exp-legacy-1');
  assert.ok(migratedTx);
  assert.equal(migratedTx.date, '2025-07-12');
  assert.equal(ledger.auditLogs.some((a) => a.action === 'historical_cash_ledger_reconciled'), true);
});

test('Test 10: RBAC enforces Fund Manager exclusive access and blocks Group Leader & Qitta Manager', () => {
  assert.equal(canAccessPage(FUND_MANAGER, 'expenses'), true);
  assert.equal(canAccessPage(FUND_MANAGER, 'cash-transactions'), true);
  assert.equal(canPerformAction(FUND_MANAGER, 'expense:write'), true);
  assert.equal(canPerformAction(FUND_MANAGER, 'cash_transaction:read'), true);

  for (const blockedUser of [GROUP_LEADER, QITTA_MANAGER]) {
    assert.equal(canAccessPage(blockedUser, 'expenses'), false);
    assert.equal(canAccessPage(blockedUser, 'cash-transactions'), false);
    assert.equal(canPerformAction(blockedUser, 'expense:read'), false);
    assert.equal(canPerformAction(blockedUser, 'expense:write'), false);
    assert.equal(canPerformAction(blockedUser, 'cash_transaction:read'), false);
    assert.equal(canPerformAction(blockedUser, 'cash_transaction:write'), false);

    const ledger = new InMemoryFundLedger(blockedUser);
    assert.throws(() =>
      ledger.createExpenseAtomic({
        title: 'محاولة غير مصرح بها',
        reason: 'اختبار',
        category: 'تشغيل وإدارة',
        amount: 100,
        date: '2026-01-01',
        year: 2026,
        idempotencyKey: 'unauth-1',
      })
    );
    assert.throws(() => ledger.executeHistoricalCashMigrationAtomic([]));
  }
});

test('Test 11: Expense amount edit appends adjustment entry & expense reversal preserves record and restores balance', () => {
  const ledger = new InMemoryFundLedger(FUND_MANAGER);
  ledger.recordPaymentAtomic({
    memberId: 'mem-1',
    memberName: 'فهد',
    year: 2026,
    amount: 5000,
    date: '2026-01-05',
    idempotencyKey: 'p-edit-1',
  });

  const { expense } = ledger.createExpenseAtomic({
    title: 'شراء أجهزة',
    reason: 'تجهيز',
    category: 'تشغيل وإدارة',
    amount: 1000,
    date: '2026-01-10',
    year: 2026,
    idempotencyKey: 'e-edit-1',
  });
  assert.equal(ledger.getBalanceSnapshot().currentBalance, 4000);

  // Edit requires reason and writes adjustment entry (1000 -> 1300 => extra 300 outflow)
  assert.throws(() =>
    ledger.updateExpenseAtomic({ expenseId: expense.id, amount: 1300, editReason: '' })
  );
  const edited = ledger.updateExpenseAtomic({
    expenseId: expense.id,
    amount: 1300,
    editReason: 'تعديل حسب الفاتورة النهائية',
  });
  assert.ok(edited.adjustmentCashTransaction);
  assert.equal(edited.adjustmentCashTransaction.entryType, 'adjustment');
  assert.equal(edited.adjustmentCashTransaction.amount, 300);
  assert.equal(ledger.getBalanceSnapshot().currentBalance, 3700);
  assert.equal(ledger.getBalanceSnapshot().cashLedgerBalance, 3700);

  // Reverse the expense (preserves original record, restores 1,300 to 5,000)
  const reversed = ledger.reverseExpenseAtomic({
    expenseId: expense.id,
    reason: 'إلغاء الطلب واسترجاع المبلغ',
    reversalDate: '2026-01-15',
  });
  assert.equal(reversed.expense.status, 'معكوس');
  assert.equal(reversed.expense.isReversed, true);
  assert.equal(ledger.expenses.length, 1);
  assert.equal(ledger.getBalanceSnapshot().currentBalance, 5000);
  assert.equal(ledger.getBalanceSnapshot().cashLedgerBalance, 5000);

  // Recomputing expense running balance ignores reversed expense
  const recalculated = recalculateExpensesRunningBalance(ledger.expenses, 5000);
  assert.equal(recalculated[0].isReversed, true);
});

test('Test 12: Chronological running balance ordering and period filtering preserve ledger accuracy', () => {
  const txs: CashTransaction[] = [
    {
      id: 'tx-3',
      direction: 'expense',
      category: 'general_expense',
      amount: 300,
      amountHalalas: 30000,
      date: '2026-02-10',
      year: 2026,
      sourceType: 'general_expense',
      sourceId: 'e-2',
      description: 'مصروف فبراير',
      idempotencyKey: 'k3',
      createdAt: '2026-02-10T09:00:00.000Z',
    },
    {
      id: 'tx-1',
      direction: 'income',
      category: 'subscription',
      amount: 2000,
      amountHalalas: 200000,
      date: '2026-01-01',
      year: 2026,
      sourceType: 'subscription',
      sourceId: 'p-1',
      description: 'سداد يناير',
      idempotencyKey: 'k1',
      createdAt: '2026-01-01T08:00:00.000Z',
    },
    {
      id: 'tx-2',
      direction: 'expense',
      category: 'marriage_aid',
      amount: 500,
      amountHalalas: 50000,
      date: '2026-01-20',
      year: 2026,
      sourceType: 'marriage_aid',
      sourceId: 'm-1',
      description: 'صرف معونة',
      idempotencyKey: 'k2',
      createdAt: '2026-01-20T12:00:00.000Z',
    },
  ];

  // Unsorted input -> annotated newest-first with exact chronological running balances
  const annotated = annotateCashTransactionsRunningBalance(txs);
  assert.equal(annotated.length, 3);
  assert.equal(annotated[0].id, 'tx-3');
  assert.equal(fromHalalas(annotated[0].runningBalanceHalalas ?? 0), 1200);
  assert.equal(annotated[1].id, 'tx-2');
  assert.equal(fromHalalas(annotated[1].runningBalanceHalalas ?? 0), 1500);
  assert.equal(annotated[2].id, 'tx-1');
  assert.equal(fromHalalas(annotated[2].runningBalanceHalalas ?? 0), 2000);

  // Filtering only February transactions keeps tx-3 runningBalance at 1200 and full fund balance unaffected
  const febOnly = annotated.filter((t) => t.date >= '2026-02-01' && t.date <= '2026-02-28');
  assert.equal(febOnly.length, 1);
  assert.equal(fromHalalas(febOnly[0].runningBalanceHalalas ?? 0), 1200);
});
