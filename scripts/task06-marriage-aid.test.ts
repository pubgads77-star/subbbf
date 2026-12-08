import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFundLiquidityHalalas,
  computeMarriageAidAmounts,
  computeMarriageAidPortfolioSummary,
  computeNetGeneralExpensesCashOutflowHalalas,
  computeNetMarriageAidCashOutflowHalalas,
  getMemberPriorMarriageAids,
  normalizeMarriageAidEligibility,
  normalizeMarriageAidStatus,
  planMarriageAidDisbursement,
  planMarriageAidDisbursementReversal,
  resolveAidMemberDetails,
  searchMembersForMarriageAid,
  validateApproveMarriageAid,
  validateCancelMarriageAid,
  validateCreateMarriageAidInput,
  validateEditMarriageAid,
  validateRejectMarriageAid,
} from '../src/utils/marriageAid';
import {
  addCurrency,
  fromHalalas,
  subtractCurrency,
  sumEffectivePayments,
  toHalalas,
} from '../src/utils/formatters';
import {
  ALL_PAGE_IDS,
  assertAuthorized,
  canAccessPage,
  canPerformAction,
  getDefaultLandingPage,
  sanitizePermissionsForRole,
} from '../src/services/rbac';
import type {
  CashTransaction,
  Expense,
  MarriageAid,
  MarriageAidDisbursement,
  Member,
  PaymentRecord,
  SystemUser,
} from '../src/types';

function makeRealMembers(): Member[] {
  return [
    {
      id: 'mem-1',
      serial: 1,
      name: 'فهد بن سعد المحسن',
      nationalId: '1011223344',
      birthDate: '1998-03-10',
      phone: '0501111111',
      joinDate: '2024-01-01',
      groupId: 'grp-1',
      groupName: 'مجموعة 1',
      memberStatus: 'نشط',
      subscriptionStatus: 'مسدد',
      paidAmount: 2000,
      remainingAmount: 0,
      lastPaymentDate: '2026-01-15',
    },
    {
      id: 'mem-2',
      serial: 2,
      name: 'سلطان بن محمد المحسن',
      nationalId: '1022334455',
      birthDate: '1995-07-20',
      phone: '0502222222',
      joinDate: '2024-02-01',
      groupId: 'grp-2',
      groupName: 'مجموعة 2',
      memberStatus: 'نشط',
      subscriptionStatus: 'متأخر',
      paidAmount: 500,
      remainingAmount: 1500,
      lastPaymentDate: '2025-11-10',
    },
    {
      id: 'mem-3',
      serial: 3,
      name: 'راشد بن خالد المحسن',
      nationalId: '1033445566',
      birthDate: '2009-01-01',
      phone: '0503333333',
      joinDate: '2025-01-01',
      groupId: 'grp-1',
      groupName: 'مجموعة 1',
      memberStatus: 'موقوف',
      subscriptionStatus: 'متأخر',
      paidAmount: 0,
      remainingAmount: 0,
      lastPaymentDate: '—',
    },
  ];
}

function makeBaseLedger(): {
  payments: PaymentRecord[];
  expenses: Expense[];
  cashTransactions: CashTransaction[];
} {
  return {
    payments: [
      {
        id: 'pay-1',
        receiptNumber: 'REC-2026-0001',
        memberId: 'mem-1',
        memberName: 'فهد بن سعد المحسن',
        groupId: 'grp-1',
        year: 2026,
        months: [0, 1, 2],
        monthsLabel: 'يناير - مارس',
        coversFounding: true,
        dueAmount: 10000,
        amount: 10000,
        remainingAmount: 0,
        paymentMethod: 'تحويل بنكي',
        status: 'مسدد',
        date: '2026-01-15',
      },
    ],
    expenses: [
      {
        id: 'exp-1',
        operationNumber: 'EXP-2026-0001',
        title: 'مصروف تشغيل إداري',
        reason: 'ضيافة الاجتماع السنوي',
        category: 'تشغيل وإدارة',
        amount: 1500,
        year: 2026,
        date: '2026-02-01',
        balanceBefore: 10000,
        balanceAfter: 8500,
        recordedBy: 'مدير الصندوق',
      },
    ],
    cashTransactions: [
      {
        id: 'tx-pay-1',
        direction: 'income',
        category: 'subscription',
        amount: 10000,
        amountHalalas: 1000000,
        date: '2026-01-15',
        year: 2026,
        sourceType: 'subscription',
        sourceId: 'pay-1',
        memberId: 'mem-1',
        memberName: 'فهد بن سعد المحسن',
        groupId: 'grp-1',
        description: 'تحصيل اشتراك وتأسيس',
        recordedBy: 'مدير الصندوق',
      },
      {
        id: 'tx-exp-1',
        direction: 'expense',
        category: 'general_expense',
        amount: 1500,
        amountHalalas: 150000,
        date: '2026-02-01',
        year: 2026,
        sourceType: 'general_expense',
        sourceId: 'exp-1',
        description: 'مصروف تشغيل إداري',
        recordedBy: 'مدير الصندوق',
      },
    ],
  };
}

function computeFundBalance(
  payments: PaymentRecord[],
  expenses: Expense[],
  cashTransactions: CashTransaction[],
  year?: number
): number {
  const rev = sumEffectivePayments(
    year === undefined ? payments : payments.filter((p) => p.year === year)
  );
  const exp = addCurrency(
    ...(year === undefined ? expenses : expenses.filter((e) => e.year === year)).map((e) => e.amount)
  );
  const aidOutflow = fromHalalas(
    computeNetMarriageAidCashOutflowHalalas(
      cashTransactions,
      year === undefined ? undefined : { year }
    )
  );
  return subtractCurrency(subtractCurrency(rev, exp), aidOutflow);
}

test('1. Beneficiary must come from real DB members & live identity resolves via memberId after member rename', () => {
  const members = makeRealMembers();

  const searchRes = searchMembersForMarriageAid(members, 'فهد');
  assert.equal(searchRes.length, 1);
  assert.equal(searchRes[0].id, 'mem-1');

  const missingMemberValidation = validateCreateMarriageAidInput(
    {
      memberId: 'non-existent-member',
      amount: 5000,
      requestDate: '2026-03-01',
      eligibilityStatus: 'مؤهل',
      initialStage: 'قيد المراجعة',
    },
    members,
    []
  );
  assert.equal(missingMemberValidation.ok, false);
  if (!missingMemberValidation.ok) {
    assert.equal(missingMemberValidation.code, 'MEMBER_NOT_FOUND');
  }

  const aid: MarriageAid = {
    id: 'aid-1',
    requestNumber: 'MA-2026-0001',
    memberId: 'mem-1',
    memberName: 'فهد بن سعد المحسن',
    nationalId: '1011223344',
    birthDate: '1998-03-10',
    groupId: 'grp-1',
    groupName: 'مجموعة 1',
    amount: 5000,
    disbursedAmount: 0,
    remainingAmount: 5000,
    dueDate: '2026-03-01',
    requestDate: '2026-03-01',
    eligibilityStatus: 'مؤهل',
    status: 'معتمدة ولم تصرف',
    notes: 'زواج ميمون',
  };

  // Rename member in master DB without mutating aid snapshot
  const updatedMembers = members.map((m) =>
    m.id === 'mem-1'
      ? { ...m, name: 'فهد سعد عبدالله المحسن', groupId: 'grp-2', groupName: 'مجموعة 2' }
      : m
  );

  const resolved = resolveAidMemberDetails(aid, updatedMembers);
  assert.equal(resolved.isLinked, true);
  assert.equal(resolved.memberName, 'فهد سعد عبدالله المحسن');
  assert.equal(resolved.groupName, 'مجموعة 2');
});

test('2. Eligibility requires explicit Manager approval (birthDate or DB presence alone never grants eligibility)', () => {
  const members = makeRealMembers();

  // Attempt direct approval while eligibility is 'يحتاج إلى مراجعة' or 'غير مؤهل'
  const unverifiedCreate = validateCreateMarriageAidInput(
    {
      memberId: 'mem-1',
      amount: 4000,
      requestDate: '2026-03-05',
      eligibilityStatus: 'يحتاج إلى مراجعة',
      initialStage: 'معتمدة ولم تصرف',
    },
    members,
    []
  );
  assert.equal(unverifiedCreate.ok, false);
  if (!unverifiedCreate.ok) {
    assert.equal(unverifiedCreate.code, 'ELIGIBILITY_REQUIRED_FOR_APPROVAL');
  }

  // Allowed to record under review first
  const pendingCreate = validateCreateMarriageAidInput(
    {
      memberId: 'mem-1',
      amount: 4000,
      requestDate: '2026-03-05',
      eligibilityStatus: 'يحتاج إلى مراجعة',
      initialStage: 'قيد المراجعة',
    },
    members,
    []
  );
  assert.equal(pendingCreate.ok, true);

  const pendingAid: MarriageAid = {
    id: 'aid-pending',
    memberId: 'mem-1',
    memberName: 'فهد بن سعد المحسن',
    nationalId: '1011223344',
    amount: 4000,
    disbursedAmount: 0,
    remainingAmount: 4000,
    dueDate: '2026-03-05',
    requestDate: '2026-03-05',
    eligibilityStatus: 'يحتاج إلى مراجعة',
    status: 'قيد المراجعة',
    notes: '',
  };

  const approveBlocked = validateApproveMarriageAid(pendingAid, 'غير مؤهل');
  assert.equal(approveBlocked.ok, false);

  const approveOk = validateApproveMarriageAid(pendingAid, 'مؤهل');
  assert.equal(approveOk.ok, true);
  if (approveOk.ok) {
    assert.equal(approveOk.data.nextStatus, 'معتمدة ولم تصرف');
  }
});

test('3. Repeat-aid policy detects prior aids, enforces confirmation/single-only rules, and ignores rejected/cancelled priors', () => {
  const members = makeRealMembers();
  const existingApproved: MarriageAid = {
    id: 'aid-prev',
    memberId: 'mem-1',
    memberName: 'فهد بن سعد المحسن',
    nationalId: '1011223344',
    amount: 5000,
    disbursedAmount: 5000,
    remainingAmount: 0,
    dueDate: '2025-01-10',
    requestDate: '2025-01-10',
    disbursementDate: '2025-01-15',
    eligibilityStatus: 'مؤهل',
    status: 'صُرفت بالكامل',
    notes: '',
  };

  const summary = getMemberPriorMarriageAids([existingApproved], 'mem-1');
  assert.equal(summary.hasPriorAid, true);
  assert.equal(summary.hasActiveOrCompletedAid, true);
  assert.equal(summary.totalDisbursedPrior, 5000);

  // Policy: require_confirmation blocks unacknowledged repeat
  const blockedConfirm = validateCreateMarriageAidInput(
    {
      memberId: 'mem-1',
      amount: 3000,
      requestDate: '2026-04-01',
      eligibilityStatus: 'مؤهل',
      initialStage: 'قيد المراجعة',
      repeatAidAcknowledged: false,
      repeatAidJustification: '',
    },
    members,
    [existingApproved],
    'require_confirmation'
  );
  assert.equal(blockedConfirm.ok, false);
  if (!blockedConfirm.ok) {
    assert.equal(blockedConfirm.code, 'REPEAT_AID_CONFIRMATION_REQUIRED');
  }

  // Passes with explicit acknowledgment and valid justification
  const allowedConfirm = validateCreateMarriageAidInput(
    {
      memberId: 'mem-1',
      amount: 3000,
      requestDate: '2026-04-01',
      eligibilityStatus: 'مؤهل',
      initialStage: 'معتمدة ولم تصرف',
      repeatAidAcknowledged: true,
      repeatAidJustification: 'موافقة مجلس الصندوق على زواج ثانٍ موثق',
    },
    members,
    [existingApproved],
    'require_confirmation'
  );
  assert.equal(allowedConfirm.ok, true);

  // Policy: single_only blocks any repeat
  const blockedSingle = validateCreateMarriageAidInput(
    {
      memberId: 'mem-1',
      amount: 3000,
      requestDate: '2026-04-01',
      eligibilityStatus: 'مؤهل',
      initialStage: 'قيد المراجعة',
      repeatAidAcknowledged: true,
      repeatAidJustification: 'سبب مبرر',
    },
    members,
    [existingApproved],
    'single_only'
  );
  assert.equal(blockedSingle.ok, false);
  if (!blockedSingle.ok) {
    assert.equal(blockedSingle.code, 'REPEAT_AID_BLOCKED');
  }

  // Rejected prior aid does NOT count as active/completed duplicate
  const rejectedPrior: MarriageAid = { ...existingApproved, id: 'aid-rej', status: 'مرفوضة', disbursedAmount: 0 };
  const afterRejected = validateCreateMarriageAidInput(
    {
      memberId: 'mem-1',
      amount: 5000,
      requestDate: '2026-04-01',
      eligibilityStatus: 'مؤهل',
      initialStage: 'معتمدة ولم تصرف',
    },
    members,
    [rejectedPrior],
    'single_only'
  );
  assert.equal(afterRejected.ok, true);
});

test('4. Workflow lifecycle: partial & full disbursements, overpayment prevention, reversal, cancel/edit locks, and single fund balance deduction', () => {
  const ledger = makeBaseLedger();
  // Initial fund balance: 10,000 revenue - 1,500 general expense = 8,500
  assert.equal(computeFundBalance(ledger.payments, ledger.expenses, ledger.cashTransactions, 2026), 8500);

  let aid: MarriageAid = {
    id: 'aid-flow-1',
    requestNumber: 'MA-2026-0001',
    memberId: 'mem-2',
    memberName: 'سلطان بن محمد المحسن',
    nationalId: '1022334455',
    amount: 5000,
    disbursedAmount: 0,
    remainingAmount: 5000,
    dueDate: '2026-03-10',
    requestDate: '2026-03-10',
    eligibilityStatus: 'يحتاج إلى مراجعة',
    status: 'قيد المراجعة',
    notes: 'بانتظار إرفاق العقد',
  };
  const disbursements: MarriageAidDisbursement[] = [];

  // Cannot disburse while pending review
  const prematureDisburse = planMarriageAidDisbursement(
    aid,
    { amount: 2000, disbursementDate: '2026-03-11', paymentMethod: 'تحويل بنكي' },
    disbursements
  );
  assert.equal(prematureDisburse.ok, false);

  // Pending aid has ZERO fund impact
  assert.equal(computeFundBalance(ledger.payments, ledger.expenses, ledger.cashTransactions, 2026), 8500);

  // Approve aid -> 'معتمدة ولم تصرف' (still ZERO fund cash impact)
  const approval = validateApproveMarriageAid(aid, 'مؤهل', disbursements);
  assert.equal(approval.ok, true);
  aid = {
    ...aid,
    eligibilityStatus: 'مؤهل',
    status: 'معتمدة ولم تصرف',
  };
  assert.equal(computeFundBalance(ledger.payments, ledger.expenses, ledger.cashTransactions, 2026), 8500);

  // Overpayment check (> 5000)
  const overPay = planMarriageAidDisbursement(
    aid,
    { amount: 5500, disbursementDate: '2026-03-12', paymentMethod: 'تحويل بنكي' },
    disbursements,
    toHalalas(8500)
  );
  assert.equal(overPay.ok, false);
  if (!overPay.ok) {
    assert.equal(overPay.code, 'OVER_DISBURSEMENT');
  }

  // First partial disbursement: 2,000 SAR
  const part1 = planMarriageAidDisbursement(
    aid,
    {
      amount: 2000,
      disbursementDate: '2026-03-12',
      paymentMethod: 'تحويل بنكي',
      referenceNumber: 'TRF-101',
    },
    disbursements,
    toHalalas(8500)
  );
  assert.equal(part1.ok, true);
  if (!part1.ok) throw new Error('expected part1 ok');
  assert.equal(part1.data.nextStatus, 'صُرفت جزئياً');
  assert.equal(part1.data.nextDisbursedAmount, 2000);
  assert.equal(part1.data.nextRemainingAmount, 3000);
  assert.equal(part1.data.exceedsFundBalance, false);

  const disb1: MarriageAidDisbursement = {
    id: 'mad-1',
    voucherNumber: 'MAD-2026-00001',
    aidId: aid.id,
    requestNumber: aid.requestNumber,
    memberId: aid.memberId,
    memberName: aid.memberName,
    nationalId: aid.nationalId,
    entryType: 'disbursement',
    amount: 2000,
    amountHalalas: 200000,
    disbursementDate: '2026-03-12',
    paymentMethod: 'تحويل بنكي',
    referenceNumber: 'TRF-101',
    recordedBy: 'مدير الصندوق',
    recordedAt: '2026-03-12T10:00:00.000Z',
    isReversed: false,
  };
  disbursements.push(disb1);
  aid = {
    ...aid,
    status: part1.data.nextStatus,
    disbursedAmount: part1.data.nextDisbursedAmount,
    remainingAmount: part1.data.nextRemainingAmount,
    disbursementDate: part1.data.disbursementDate,
  };
  ledger.cashTransactions.push({
    id: 'tx-mad-1',
    direction: 'expense',
    category: 'marriage_aid',
    amount: 2000,
    amountHalalas: 200000,
    date: '2026-03-12',
    year: 2026,
    sourceType: 'marriage_aid',
    sourceId: disb1.id,
    memberId: aid.memberId,
    description: 'صرف معونة زواج دفعة أولى',
    recordedBy: 'مدير الصندوق',
  });

  // Fund balance deducted ONCE by 2,000 -> 6,500
  assert.equal(computeFundBalance(ledger.payments, ledger.expenses, ledger.cashTransactions, 2026), 6500);
  // General expenses remain strictly separated at 1,500
  assert.equal(fromHalalas(computeNetGeneralExpensesCashOutflowHalalas(ledger.cashTransactions)), 1500);

  // Cannot cancel or reduce approved amount below 2,000 once disbursed
  const cancelBlocked = validateCancelMarriageAid(aid, 'تراجع إداري', disbursements);
  assert.equal(cancelBlocked.ok, false);
  if (!cancelBlocked.ok) {
    assert.equal(cancelBlocked.code, 'CANNOT_CANCEL_DISBURSED');
  }

  const reduceBelowDisbursed = validateEditMarriageAid(
    aid,
    {
      amount: 1500,
      requestDate: '2026-03-10',
      eligibilityStatus: 'مؤهل',
    },
    disbursements
  );
  assert.equal(reduceBelowDisbursed.ok, false);
  if (!reduceBelowDisbursed.ok) {
    assert.equal(reduceBelowDisbursed.code, 'AMOUNT_BELOW_DISBURSED');
  }

  // Second disbursement: remaining 3,000 SAR -> 'صُرفت بالكامل'
  const part2 = planMarriageAidDisbursement(
    aid,
    { amount: 3000, disbursementDate: '2026-03-18', paymentMethod: 'شيك' },
    disbursements,
    toHalalas(6500)
  );
  assert.equal(part2.ok, true);
  if (!part2.ok) throw new Error('expected part2 ok');
  assert.equal(part2.data.nextStatus, 'صُرفت بالكامل');
  assert.equal(part2.data.nextRemainingAmount, 0);

  const disb2: MarriageAidDisbursement = {
    id: 'mad-2',
    voucherNumber: 'MAD-2026-00002',
    aidId: aid.id,
    requestNumber: aid.requestNumber,
    memberId: aid.memberId,
    memberName: aid.memberName,
    nationalId: aid.nationalId,
    entryType: 'disbursement',
    amount: 3000,
    amountHalalas: 300000,
    disbursementDate: '2026-03-18',
    paymentMethod: 'شيك',
    recordedBy: 'مدير الصندوق',
    recordedAt: '2026-03-18T10:00:00.000Z',
    isReversed: false,
  };
  disbursements.push(disb2);
  aid = {
    ...aid,
    status: part2.data.nextStatus,
    disbursedAmount: part2.data.nextDisbursedAmount,
    remainingAmount: part2.data.nextRemainingAmount,
    disbursementDate: part2.data.disbursementDate,
  };
  ledger.cashTransactions.push({
    id: 'tx-mad-2',
    direction: 'expense',
    category: 'marriage_aid',
    amount: 3000,
    amountHalalas: 300000,
    date: '2026-03-18',
    year: 2026,
    sourceType: 'marriage_aid',
    sourceId: disb2.id,
    memberId: aid.memberId,
    description: 'صرف معونة زواج دفعة ثانية',
    recordedBy: 'مدير الصندوق',
  });

  // Fund balance: 8,500 - 5,000 = 3,500
  assert.equal(computeFundBalance(ledger.payments, ledger.expenses, ledger.cashTransactions, 2026), 3500);

  // Reverse disb2 (3,000) -> restores remaining = 3,000, status = 'صُرفت جزئياً', balance = 6,500
  const reversalPlan = planMarriageAidDisbursementReversal(
    aid,
    disb2,
    'خطأ في رقم الشيك البنكي',
    disbursements
  );
  assert.equal(reversalPlan.ok, true);
  if (!reversalPlan.ok) throw new Error('expected reversal ok');
  assert.equal(reversalPlan.data.nextStatus, 'صُرفت جزئياً');
  assert.equal(reversalPlan.data.nextDisbursedAmount, 2000);
  assert.equal(reversalPlan.data.nextRemainingAmount, 3000);
  assert.equal(reversalPlan.data.nextLastDisbursementDate, '2026-03-12');

  disb2.isReversed = true;
  disbursements.push({
    id: 'mad-rev-2',
    voucherNumber: 'MAD-REV-2026-00003',
    aidId: aid.id,
    requestNumber: aid.requestNumber,
    memberId: aid.memberId,
    memberName: aid.memberName,
    nationalId: aid.nationalId,
    entryType: 'reversal',
    reversedDisbursementId: disb2.id,
    reversalReason: reversalPlan.data.reason,
    amount: 3000,
    amountHalalas: 300000,
    disbursementDate: '2026-03-19',
    paymentMethod: disb2.paymentMethod,
    recordedBy: 'مدير الصندوق',
    recordedAt: '2026-03-19T09:00:00.000Z',
  });
  ledger.cashTransactions.push({
    id: 'tx-mad-rev-2',
    direction: 'income',
    category: 'marriage_aid',
    amount: 3000,
    amountHalalas: 300000,
    date: '2026-03-19',
    year: 2026,
    sourceType: 'marriage_aid',
    sourceId: 'mad-rev-2',
    memberId: aid.memberId,
    description: 'عكس صرف معونة زواج',
    recordedBy: 'مدير الصندوق',
  });

  // Net cash balance restored accurately to 6,500
  assert.equal(computeFundBalance(ledger.payments, ledger.expenses, ledger.cashTransactions, 2026), 6500);

  // Double reversal of same disbursement must fail
  const secondReversal = planMarriageAidDisbursementReversal(
    aid,
    disb2,
    'محاولة مكررة',
    disbursements
  );
  assert.equal(secondReversal.ok, false);
  if (!secondReversal.ok) {
    assert.equal(secondReversal.code, 'ALREADY_REVERSED');
  }
});

test('5. Cancelling or rejecting undisbursed aid keeps fund balance untouched and excludes from portfolio totals', () => {
  const undisbursedAid: MarriageAid = {
    id: 'aid-undisb',
    memberId: 'mem-1',
    memberName: 'فهد بن سعد المحسن',
    nationalId: '1011223344',
    amount: 6000,
    disbursedAmount: 0,
    remainingAmount: 6000,
    dueDate: '2026-04-01',
    requestDate: '2026-04-01',
    eligibilityStatus: 'مؤهل',
    status: 'معتمدة ولم تصرف',
    notes: '',
  };

  const cancelOk = validateCancelMarriageAid(undisbursedAid, 'تعديل الطلب من المستفيد');
  assert.equal(cancelOk.ok, true);

  const rejectOk = validateRejectMarriageAid(undisbursedAid, 'عدم استيفاء المستندات');
  assert.equal(rejectOk.ok, true);

  const cancelledRecord: MarriageAid = {
    ...undisbursedAid,
    status: 'ملغاة',
    remainingAmount: 0,
  };
  const summary = computeMarriageAidPortfolioSummary([cancelledRecord], []);
  assert.equal(summary.cancelledCount, 1);
  assert.equal(summary.totalApprovedAmount, 0);
  assert.equal(summary.totalDisbursedAmount, 0);
  assert.equal(summary.totalRemainingAmount, 0);
});

test('6. Legacy marriage aid records normalize accurately without breaking amounts', () => {
  assert.equal(normalizeMarriageAidStatus('قيد الانتظار'), 'قيد المراجعة');
  assert.equal(normalizeMarriageAidStatus('مستحقة'), 'معتمدة ولم تصرف');
  assert.equal(normalizeMarriageAidStatus('تم الصرف'), 'صُرفت بالكامل');

  assert.equal(normalizeMarriageAidEligibility(undefined, 'تم الصرف'), 'مؤهل');
  assert.equal(normalizeMarriageAidEligibility(undefined, 'مستحقة'), 'مؤهل');
  assert.equal(normalizeMarriageAidEligibility(undefined, 'قيد الانتظار'), 'يحتاج إلى مراجعة');

  const legacyPaid: MarriageAid = {
    id: 'legacy-1',
    memberId: 'mem-1',
    memberName: 'فهد',
    nationalId: '1011223344',
    amount: 5000,
    dueDate: '2025-12-01',
    disbursementDate: '2025-12-05',
    status: 'تم الصرف',
    notes: 'سجل قديم',
  };
  const paidComputed = computeMarriageAidAmounts(legacyPaid);
  assert.equal(paidComputed.canonicalStatus, 'صُرفت بالكامل');
  assert.equal(paidComputed.approvedAmount, 5000);
  assert.equal(paidComputed.disbursedAmount, 5000);
  assert.equal(paidComputed.remainingAmount, 0);

  const legacyDue: MarriageAid = {
    id: 'legacy-2',
    memberId: 'mem-2',
    memberName: 'سلطان',
    nationalId: '1022334455',
    amount: 4500,
    dueDate: '2025-12-20',
    status: 'مستحقة',
    notes: 'سجل قديم',
  };
  const dueComputed = computeMarriageAidAmounts(legacyDue);
  assert.equal(dueComputed.canonicalStatus, 'معتمدة ولم تصرف');
  assert.equal(dueComputed.disbursedAmount, 0);
  assert.equal(dueComputed.remainingAmount, 4500);
});

test('7. Strict RBAC: Fund Manager has full Marriage Aid rights; Group Leader & Qitta Manager are strictly blocked', () => {
  const adminUser: SystemUser = {
    id: 'usr-admin',
    name: 'المدير العام',
    email: 'admin@fund.local',
    role: 'مدير الصندوق',
    groupName: 'الإدارة',
    status: 'نشط',
    permissions: sanitizePermissionsForRole('مدير الصندوق', ALL_PAGE_IDS),
  };
  const groupLeader: SystemUser = {
    id: 'usr-leader',
    name: 'رئيس المجموعة',
    email: 'leader@fund.local',
    role: 'رئيس المجموعة',
    groupId: 'grp-1',
    groupName: 'مجموعة 1',
    status: 'نشط',
    // Even if tampered permissions contain marriage-aid, sanitize/RBAC blocks it
    permissions: ['dashboard', 'members', 'marriage-aid', 'reports'],
  };
  const qittaManager: SystemUser = {
    id: 'usr-qitta',
    name: 'مسؤول القطات',
    email: 'qitta@fund.local',
    role: 'مسؤول القطات',
    groupName: 'عام',
    status: 'نشط',
    permissions: ['dashboard', 'marriage-aid', 'qittat'],
  };

  // Fund Manager
  assert.equal(canAccessPage(adminUser, 'marriage-aid'), true);
  assert.equal(canPerformAction(adminUser, 'marriage_aid:read'), true);
  assert.equal(canPerformAction(adminUser, 'marriage_aid:write'), true);
  assert.equal(assertAuthorized(adminUser, 'marriage_aid:write').ok, true);

  // Group Leader
  assert.equal(canAccessPage(groupLeader, 'marriage-aid'), false);
  assert.equal(canPerformAction(groupLeader, 'marriage_aid:read'), false);
  assert.equal(canPerformAction(groupLeader, 'marriage_aid:write'), false);
  assert.equal(assertAuthorized(groupLeader, 'marriage_aid:write').ok, false);

  // Qitta Manager: ONLY 'qittat'
  assert.deepEqual(sanitizePermissionsForRole('مسؤول القطات', ALL_PAGE_IDS), ['qittat']);
  assert.equal(getDefaultLandingPage(qittaManager), 'qittat');
  assert.equal(canAccessPage(qittaManager, 'qittat'), true);
  assert.equal(canAccessPage(qittaManager, 'marriage-aid'), false);
  assert.equal(canAccessPage(qittaManager, 'dashboard'), false);
  assert.equal(canPerformAction(qittaManager, 'marriage_aid:read'), false);
  assert.equal(canPerformAction(qittaManager, 'marriage_aid:write'), false);
  assert.equal(assertAuthorized(qittaManager, 'marriage_aid:read').ok, false);
});

test('8. Insufficient fund balance strictly blocks marriage aid disbursement while exact equality succeeds', () => {
  const ledger = makeBaseLedger();
  // Base ledger: 10,000 revenue - 1,500 general expense = 8,500 SAR
  const initialLiquidity = computeFundLiquidityHalalas(
    ledger.payments,
    ledger.expenses,
    ledger.cashTransactions
  );
  assert.equal(initialLiquidity.netBalance, 8500);
  assert.equal(initialLiquidity.netBalanceHalalas, 850000);

  const aid: MarriageAid = {
    id: 'aid-liq-1',
    requestNumber: 'MA-2026-0099',
    memberId: 'mem-1',
    memberName: 'فهد بن سعد المحسن',
    nationalId: '1011223344',
    amount: 10000,
    disbursedAmount: 0,
    remainingAmount: 10000,
    dueDate: '2026-03-20',
    requestDate: '2026-03-20',
    approvalDate: '2026-03-20',
    eligibilityStatus: 'مؤهل',
    status: 'معتمدة ولم تصرف',
    notes: 'اختبار رصيد الصندوق',
  };

  // Partial positive liquidity (8,500 < 9,000 requested) -> MUST FAIL with INSUFFICIENT_FUND_BALANCE
  const overLiquidity = planMarriageAidDisbursement(
    aid,
    { amount: 9000, disbursementDate: '2026-03-21', paymentMethod: 'تحويل بنكي' },
    [],
    initialLiquidity.netBalanceHalalas
  );
  assert.equal(overLiquidity.ok, false);
  if (!overLiquidity.ok) {
    assert.equal(overLiquidity.code, 'INSUFFICIENT_FUND_BALANCE');
    assert.match(overLiquidity.error, /8500/);
    assert.match(overLiquidity.error, /9000/);
  }

  // Zero liquidity -> MUST FAIL
  const zeroLiquidity = planMarriageAidDisbursement(
    aid,
    { amount: 1000, disbursementDate: '2026-03-21', paymentMethod: 'نقدي' },
    [],
    0
  );
  assert.equal(zeroLiquidity.ok, false);
  if (!zeroLiquidity.ok) {
    assert.equal(zeroLiquidity.code, 'INSUFFICIENT_FUND_BALANCE');
  }

  // Negative liquidity -> MUST FAIL
  const negativeLiquidity = planMarriageAidDisbursement(
    aid,
    { amount: 500, disbursementDate: '2026-03-21', paymentMethod: 'نقدي' },
    [],
    -50000
  );
  assert.equal(negativeLiquidity.ok, false);
  if (!negativeLiquidity.ok) {
    assert.equal(negativeLiquidity.code, 'INSUFFICIENT_FUND_BALANCE');
  }

  // Exact equality boundary (8,500 === 8,500 available) -> MUST SUCCEED
  const exactMatch = planMarriageAidDisbursement(
    aid,
    { amount: 8500, disbursementDate: '2026-03-21', paymentMethod: 'تحويل بنكي' },
    [],
    initialLiquidity.netBalanceHalalas
  );
  assert.equal(exactMatch.ok, true);
  if (exactMatch.ok) {
    assert.equal(exactMatch.data.nextStatus, 'صُرفت جزئياً');
    assert.equal(exactMatch.data.nextRemainingAmount, 1500);
    assert.equal(exactMatch.data.exceedsFundBalance, false);
  }
});

test('9. Creation validates approvalDate when initial stage is approved', () => {
  const members = makeRealMembers();

  const invalidApprovalDate = validateCreateMarriageAidInput(
    {
      memberId: 'mem-1',
      amount: 5000,
      requestDate: '2026-03-01',
      approvalDate: 'not-a-date',
      eligibilityStatus: 'مؤهل',
      initialStage: 'معتمدة ولم تصرف',
    },
    members,
    []
  );
  assert.equal(invalidApprovalDate.ok, false);
  if (!invalidApprovalDate.ok) {
    assert.equal(invalidApprovalDate.code, 'INVALID_APPROVAL_DATE');
  }

  const validApprovalDate = validateCreateMarriageAidInput(
    {
      memberId: 'mem-1',
      amount: 5000,
      requestDate: '2026-03-01',
      approvalDate: '2026-03-02',
      eligibilityStatus: 'مؤهل',
      initialStage: 'معتمدة ولم تصرف',
    },
    members,
    []
  );
  assert.equal(validApprovalDate.ok, true);
  if (validApprovalDate.ok) {
    assert.equal(validApprovalDate.data.approvalDate, '2026-03-02');
  }
});

test('10. Validation strictly rejects zero, negative, NaN amounts and malformed dates on creation & disbursement', () => {
  const members = makeRealMembers();

  for (const badAmount of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = validateCreateMarriageAidInput(
      {
        memberId: 'mem-1',
        amount: badAmount,
        requestDate: '2026-03-10',
        eligibilityStatus: 'مؤهل',
        initialStage: 'قيد المراجعة',
      },
      members,
      []
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 'INVALID_AMOUNT');
    }
  }

  const badReqDate = validateCreateMarriageAidInput(
    {
      memberId: 'mem-1',
      amount: 5000,
      requestDate: '2026-02-31',
      eligibilityStatus: 'مؤهل',
      initialStage: 'قيد المراجعة',
    },
    members,
    []
  );
  assert.equal(badReqDate.ok, false);
  if (!badReqDate.ok) {
    assert.equal(badReqDate.code, 'INVALID_DATE');
  }

  const approvedAid: MarriageAid = {
    id: 'aid-val-disb',
    memberId: 'mem-1',
    memberName: 'فهد بن سعد المحسن',
    nationalId: '1011223344',
    amount: 5000,
    disbursedAmount: 0,
    remainingAmount: 5000,
    dueDate: '2026-03-10',
    requestDate: '2026-03-10',
    eligibilityStatus: 'مؤهل',
    status: 'معتمدة ولم تصرف',
    notes: '',
  };

  for (const badDisb of [0, -50, Number.NaN]) {
    const disbRes = planMarriageAidDisbursement(
      approvedAid,
      { amount: badDisb, disbursementDate: '2026-03-15', paymentMethod: 'نقدي' },
      [],
      toHalalas(20000)
    );
    assert.equal(disbRes.ok, false);
    if (!disbRes.ok) {
      assert.equal(disbRes.code, 'INVALID_DISBURSEMENT_AMOUNT');
    }
  }

  const badDisbDate = planMarriageAidDisbursement(
    approvedAid,
    { amount: 1000, disbursementDate: 'invalid', paymentMethod: 'تحويل بنكي' },
    [],
    toHalalas(20000)
  );
  assert.equal(badDisbDate.ok, false);
  if (!badDisbDate.ok) {
    assert.equal(badDisbDate.code, 'INVALID_DATE');
  }
});

test('11. Portfolio summary computes all 8 real metrics accurately across all 6 workflow statuses', () => {
  const aids: MarriageAid[] = [
    {
      id: 'p-1',
      memberId: 'mem-1',
      memberName: 'عضو 1',
      nationalId: '1011223344',
      amount: 5000,
      disbursedAmount: 0,
      remainingAmount: 5000,
      dueDate: '2026-01-05',
      eligibilityStatus: 'يحتاج إلى مراجعة',
      status: 'قيد المراجعة',
      notes: '',
    },
    {
      id: 'p-2',
      memberId: 'mem-2',
      memberName: 'عضو 2',
      nationalId: '1022334455',
      amount: 6000,
      disbursedAmount: 0,
      remainingAmount: 6000,
      dueDate: '2026-01-10',
      eligibilityStatus: 'مؤهل',
      status: 'معتمدة ولم تصرف',
      notes: '',
    },
    {
      id: 'p-3',
      memberId: 'mem-1',
      memberName: 'عضو 1',
      nationalId: '1011223344',
      amount: 4000,
      disbursedAmount: 1500,
      remainingAmount: 2500,
      dueDate: '2026-02-01',
      eligibilityStatus: 'مؤهل',
      status: 'صُرفت جزئياً',
      notes: '',
    },
    {
      id: 'p-4',
      memberId: 'mem-2',
      memberName: 'عضو 2',
      nationalId: '1022334455',
      amount: 7000,
      disbursedAmount: 7000,
      remainingAmount: 0,
      dueDate: '2026-02-15',
      eligibilityStatus: 'مؤهل',
      status: 'صُرفت بالكامل',
      notes: '',
    },
    {
      id: 'p-5',
      memberId: 'mem-3',
      memberName: 'عضو 3',
      nationalId: '1033445566',
      amount: 5000,
      disbursedAmount: 0,
      remainingAmount: 0,
      dueDate: '2026-03-01',
      eligibilityStatus: 'غير مؤهل',
      status: 'مرفوضة',
      notes: '',
    },
    {
      id: 'p-6',
      memberId: 'mem-1',
      memberName: 'عضو 1',
      nationalId: '1011223344',
      amount: 3000,
      disbursedAmount: 0,
      remainingAmount: 0,
      dueDate: '2026-03-05',
      eligibilityStatus: 'مؤهل',
      status: 'ملغاة',
      notes: '',
    },
  ];

  const summary = computeMarriageAidPortfolioSummary(aids, []);
  assert.equal(summary.totalRequests, 6);
  assert.equal(summary.pendingReviewCount, 1);
  assert.equal(summary.approvedUndisbursedCount, 1);
  assert.equal(summary.partiallyDisbursedCount, 1);
  assert.equal(summary.fullyDisbursedCount, 1);
  assert.equal(summary.rejectedCount, 1);
  assert.equal(summary.cancelledCount, 1);
  // Active portfolio (p-1..p-4): 5000 + 6000 + 4000 + 7000 = 22,000
  assert.equal(summary.totalApprovedAmount, 22000);
  // Disbursed: 1500 + 7000 = 8,500
  assert.equal(summary.totalDisbursedAmount, 8500);
  // Remaining: 5000 + 6000 + 2500 = 13,500
  assert.equal(summary.totalRemainingAmount, 13500);
});

test('12. ComputeFundLiquidityHalalas guarantees single deduction without double-counting general_expense or marriage_aid', () => {
  const ledger = makeBaseLedger();
  // Base: 10,000 payment, 1,500 general expense (both in expenses[] and cashTransactions[]), 0 marriage aid
  ledger.cashTransactions.push({
    id: 'tx-ma-1',
    direction: 'expense',
    category: 'marriage_aid',
    amount: 2500,
    amountHalalas: 250000,
    date: '2026-03-01',
    year: 2026,
    sourceType: 'marriage_aid',
    sourceId: 'mad-10',
    memberId: 'mem-1',
    description: 'صرف معونة زواج',
    recordedBy: 'مدير الصندوق',
  });

  // With both expenses[] and cashTransactions['general_expense'] present, general expense MUST be deducted only ONCE
  const liquidity = computeFundLiquidityHalalas(
    ledger.payments,
    ledger.expenses,
    ledger.cashTransactions
  );
  assert.equal(liquidity.totalPaymentsHalalas, 1000000);
  assert.equal(liquidity.effectiveGeneralExpensesHalalas, 150000);
  assert.equal(liquidity.marriageCashOutflowHalalas, 250000);
  assert.equal(liquidity.netBalance, 6000); // 10000 - 1500 - 2500

  // Legacy fallback: when no general_expense cashTransactions exist, falls back to expenses[] safely
  const cashWithoutGeneral = ledger.cashTransactions.filter(
    (t) => t.category !== 'general_expense'
  );
  const fallbackLiquidity = computeFundLiquidityHalalas(
    ledger.payments,
    ledger.expenses,
    cashWithoutGeneral
  );
  assert.equal(fallbackLiquidity.effectiveGeneralExpensesHalalas, 150000);
  assert.equal(fallbackLiquidity.netBalance, 6000);
});

test('13. Reload reconciliation recomputes exact disbursed & remaining amounts from voucher ledger', () => {
  const aidWithStaleCache: MarriageAid = {
    id: 'aid-reconcile',
    memberId: 'mem-1',
    memberName: 'فهد بن سعد المحسن',
    nationalId: '1011223344',
    amount: 5000,
    disbursedAmount: 0,
    remainingAmount: 5000,
    dueDate: '2026-03-01',
    eligibilityStatus: 'مؤهل',
    status: 'معتمدة ولم تصرف',
    notes: '',
  };

  const vouchers: MarriageAidDisbursement[] = [
    {
      id: 'v-1',
      voucherNumber: 'MAD-2026-00010',
      aidId: 'aid-reconcile',
      memberId: 'mem-1',
      memberName: 'فهد بن سعد المحسن',
      nationalId: '1011223344',
      entryType: 'disbursement',
      amount: 2000,
      amountHalalas: 200000,
      disbursementDate: '2026-03-05',
      paymentMethod: 'تحويل بنكي',
      recordedBy: 'مدير الصندوق',
      recordedAt: '2026-03-05T10:00:00.000Z',
      isReversed: true,
    },
    {
      id: 'v-2',
      voucherNumber: 'MAD-REV-2026-00011',
      aidId: 'aid-reconcile',
      memberId: 'mem-1',
      memberName: 'فهد بن سعد المحسن',
      nationalId: '1011223344',
      entryType: 'reversal',
      reversedDisbursementId: 'v-1',
      reversalReason: 'تصحيح خطأ',
      amount: 2000,
      amountHalalas: 200000,
      disbursementDate: '2026-03-06',
      paymentMethod: 'تحويل بنكي',
      recordedBy: 'مدير الصندوق',
      recordedAt: '2026-03-06T10:00:00.000Z',
    },
    {
      id: 'v-3',
      voucherNumber: 'MAD-2026-00012',
      aidId: 'aid-reconcile',
      memberId: 'mem-1',
      memberName: 'فهد بن سعد المحسن',
      nationalId: '1011223344',
      entryType: 'disbursement',
      amount: 3250.5,
      amountHalalas: 325050,
      disbursementDate: '2026-03-07',
      paymentMethod: 'شيك',
      recordedBy: 'مدير الصندوق',
      recordedAt: '2026-03-07T10:00:00.000Z',
      isReversed: false,
    },
  ];

  const reconciled = computeMarriageAidAmounts(aidWithStaleCache, vouchers);
  assert.equal(reconciled.disbursedAmount, 3250.5);
  assert.equal(reconciled.remainingAmount, 1749.5);
  assert.equal(reconciled.canonicalStatus, 'صُرفت جزئياً');
});

test('14. Suspended accounts and member search rules behave strictly', () => {
  const suspendedAdmin: SystemUser = {
    id: 'usr-susp',
    name: 'مدير موقوف',
    email: 'susp@fund.local',
    role: 'مدير الصندوق',
    groupName: 'الإدارة',
    status: 'موقوف',
    permissions: ALL_PAGE_IDS,
  };
  assert.equal(canAccessPage(suspendedAdmin, 'marriage-aid'), false);
  assert.equal(assertAuthorized(suspendedAdmin, 'marriage_aid:write').ok, false);

  const members = makeRealMembers();
  assert.equal(searchMembersForMarriageAid(members, '1022334455')[0]?.id, 'mem-2');
  assert.equal(searchMembersForMarriageAid(members, 'راشد')[0]?.id, 'mem-3');
  assert.equal(searchMembersForMarriageAid(members, '3').some((m) => m.id === 'mem-3'), true);
});


