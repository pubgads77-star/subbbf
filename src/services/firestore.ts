import {
  collection,
  getDocs,
  getDoc,
  doc,
  query,
  where,
  orderBy,
  limit,
  writeBatch,
  serverTimestamp,
  Timestamp,
  setDoc,
  updateDoc,
  runTransaction,
  DocumentSnapshot,
  deleteDoc,
  startAfter,
} from 'firebase/firestore';
import { createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { auth, db, getSecondaryAuth } from '../config/firebase';
import {
  Member,
  Group,
  YearConfig,
  MemberYearSubscription,
  PaymentAllocation,
  PaymentRecord,
  Qitta,
  QittaPayment,
  MarriageAid,
  MarriageAidDisbursement,
  MarriageAidEligibilityStatus,
  MarriageAidStatus,
  Expense,
  ExpenseCategory,
  FundSettings,
  SystemUser,
  SessionUser,
  PageId,
  PaymentMethod,
  CashTransaction,
  CashTransactionCategory,
  CashTransactionDirection,
  Due,
  DueType,
  AuditLog,
  Notification,
  NotificationType,
  RepeatMarriageAidPolicy,
  YearStatus,
} from '../types';
import { toHalalas, fromHalalas, isFutureScheduledYear, isEligibleForFund, getTodayIsoDate } from '../utils/formatters';
import {
  buildDueDocId,
  computeDueStatus,
  getDueDisplayLabel,
  inferCalendarType,
  isMemberEligibleForDues,
  isYearScheduledFuture,
  validateYearConfigInput,
} from '../utils/financialYears';
import {
  computeQittaParticipantStatus,
  computeQittaStatus,
  generateQittaReceiptNumber,
  normalizeQittaStatus,
  QittaEditDraft,
  QittaMemberCandidate,
  validateAndBuildQittaEditPlan,
  validateQittaCancellation,
  validateQittaPaymentInput,
} from '../utils/qittat';
import {
  computeFundLiquidityHalalas,
  computeMarriageAidAmounts,
  isValidIsoDateString,
  normalizeMarriageAidEligibility,
  normalizeMarriageAidStatus,
  planMarriageAidDisbursement,
  planMarriageAidDisbursementReversal,
  validateApproveMarriageAid,
  validateCancelMarriageAid,
  validateEditMarriageAid,
  validateRejectMarriageAid,
} from '../utils/marriageAid';
import {
  annotateCashTransactionsRunningBalance,
  computeUnifiedFundBalance,
  isExpenseReversed,
} from '../utils/fundBalance';
import type { ReconciliationProposedAction } from '../utils/reconciliation';
import { AppAction, assertAuthorized, isFundManager, sanitizePermissionsForRole } from './rbac';

let activeActor: SystemUser | null = null;

export function setCurrentActor(actor: SystemUser | null): void {
  activeActor = actor;
}

export function getCurrentActor(): SystemUser | null {
  return activeActor;
}

function enforceServiceAuth(action: AppAction, targetGroupId?: string | null): void {
  if (activeActor) {
    const res = assertAuthorized(activeActor, action, targetGroupId);
    if (!res.ok) {
      throw new Error(res.error);
    }
    return;
  }
  if (!auth.currentUser) {
    throw new Error('غير مصرح: يجب تسجيل الدخول لتنفيذ هذا الإجراء.');
  }
}

async function commitBatchedOps(
  ops: Array<(batch: ReturnType<typeof writeBatch>) => void>
): Promise<void> {
  if (ops.length === 0) return;
  const CHUNK_SIZE = 200;
  for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const batch = writeBatch(db);
    const slice = ops.slice(i, i + CHUNK_SIZE);
    slice.forEach((fn) => fn(batch));
    await batch.commit();
  }
}

export interface MemberDirectoryEntry {
  id: string;
  name: string;
  groupId: string;
  groupName: string;
  memberStatus: 'نشط' | 'موقوف';
  isEligible?: boolean;
}

export interface ImportResult {
  imported: number;
  skipped: number;
  errors: string[];
  details: string[];
}

function toMember(docSnap: any): Member {
  const data = docSnap.data();
  const joinDate =
    typeof data.join_date === 'string' && data.join_date
      ? data.join_date
      : data.join_date?.toDate?.()?.toISOString().split('T')[0] ??
        data.created_at?.toDate?.()?.toISOString().split('T')[0] ??
        '';
  const createdAt =
    typeof data.created_at === 'string' && data.created_at
      ? data.created_at
      : data.created_at?.toDate?.()?.toISOString() ??
        (joinDate ? `${joinDate}T00:00:00.000Z` : '');

  return {
    id: docSnap.id,
    serial: data.serial,
    name: data.name ?? '',
    nationalId: String(data.national_id ?? ''),
    birthDate:
      typeof data.birth_date === 'string'
        ? data.birth_date
        : data.birth_date?.toDate?.()?.toISOString().split('T')[0] ?? '',
    groupId: data.group_id ?? '',
    groupName: data.group_name ?? '',
    joinDate,
    createdAt,
    memberStatus: data.member_status ?? 'نشط',
    subscriptionStatus: data.subscription_status ?? 'متأخر',
    phone: data.phone,
  };
}

function toGroup(docSnap: any): Group {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    name: data.name ?? '',
    leaderId: data.leader_id ?? data.leaderId ?? '',
    leaderUserId: data.leader_user_id ?? data.leaderUserId ?? undefined,
    leaderName: data.leader_name ?? data.leaderName ?? '',
    description: data.description ?? '',
    status: data.status === 'مؤرشفة' ? 'مؤرشفة' : 'نشط',
    createdAt:
      typeof data.created_at === 'string'
        ? data.created_at
        : data.created_at?.toDate?.()?.toISOString().split('T')[0] ?? '',
  };
}

function toYearConfig(docSnap: any): YearConfig {
  const data = docSnap.data();
  const year = Number(data.year ?? docSnap.id);
  const foundingFee =
    data.founding_fee_halalas !== undefined
      ? fromHalalas(Number(data.founding_fee_halalas))
      : data.founding_fee !== undefined
        ? fromHalalas(Number(data.founding_fee))
        : Number(data.foundingFee ?? 0);
  const monthlyFee =
    data.monthly_fee_halalas !== undefined
      ? fromHalalas(Number(data.monthly_fee_halalas))
      : data.monthly_fee !== undefined
        ? fromHalalas(Number(data.monthly_fee))
        : Number(data.monthlyFee ?? 0);

  return {
    year,
    foundingFee,
    monthlyFee,
    monthsCount: Number(data.months_count ?? 12),
    status: data.status as YearStatus | undefined,
    isCurrent: data.is_current !== undefined ? Boolean(data.is_current) : undefined,
    calendarType: data.calendar_type ?? inferCalendarType(year),
    createdAt: data.created_at?.toDate?.()?.toISOString() ?? (typeof data.created_at === 'string' ? data.created_at : undefined),
    updatedAt: data.updated_at?.toDate?.()?.toISOString() ?? (typeof data.updated_at === 'string' ? data.updated_at : undefined),
  };
}

function toSubscription(docSnap: any): MemberYearSubscription {
  const data = docSnap.data();
  return {
    memberId: data.member_id,
    year: data.year,
    foundingStatus: data.founding_status,
    foundingPaidAmount: fromHalalas(data.founding_paid_halalas ?? 0),
    months: data.months ?? Array(12).fill('overdue'),
    monthPaidAmounts: (data.month_paid_halalas ?? Array(12).fill(0)).map((v: number) => fromHalalas(v)),
  };
}

function toPayment(docSnap: any): PaymentRecord {
  const data = docSnap.data();
  const rawAllocations = Array.isArray(data.allocations) ? data.allocations : undefined;
  const allocations: PaymentAllocation[] | undefined = rawAllocations
    ? rawAllocations.map((a: any) => ({
        dueId: String(a.due_id ?? a.dueId ?? ''),
        type: (a.type === 'founding' ? 'founding' : 'monthly') as DueType,
        monthKey: a.month_key !== undefined && a.month_key !== null ? Number(a.month_key) : a.monthKey,
        label: String(a.label ?? ''),
        year: Number(a.year ?? data.year ?? 0),
        amountDueBefore: fromHalalas(Number(a.amount_due_before_halalas ?? 0)),
        amountPaidBefore: fromHalalas(Number(a.amount_paid_before_halalas ?? 0)),
        amountRemainingBefore: fromHalalas(Number(a.amount_remaining_before_halalas ?? 0)),
        allocatedAmount: fromHalalas(Number(a.allocated_halalas ?? 0)),
        amountRemainingAfter: fromHalalas(Number(a.amount_remaining_after_halalas ?? 0)),
        amountDueBeforeHalalas: Number(a.amount_due_before_halalas ?? 0),
        amountPaidBeforeHalalas: Number(a.amount_paid_before_halalas ?? 0),
        amountRemainingBeforeHalalas: Number(a.amount_remaining_before_halalas ?? 0),
        allocatedHalalas: Number(a.allocated_halalas ?? 0),
        amountRemainingAfterHalalas: Number(a.amount_remaining_after_halalas ?? 0),
      }))
    : undefined;

  return {
    id: docSnap.id,
    receiptNumber: data.receipt_number ?? undefined,
    entryType: data.entry_type === 'reversal' ? 'reversal' : 'payment',
    isReversed: Boolean(data.is_reversed),
    reversedAt:
      data.reversed_at?.toDate?.()?.toISOString() ??
      (typeof data.reversed_at === 'string' ? data.reversed_at : undefined),
    reversedByUid: data.reversed_by_uid ?? undefined,
    reversedByName: data.reversed_by_name ?? undefined,
    reversalReason: data.reversal_reason ?? undefined,
    reversalPaymentId: data.reversal_payment_id ?? undefined,
    reversedPaymentId: data.reversed_payment_id ?? undefined,
    memberId: data.member_id,
    memberName: data.member_name,
    nationalId: data.national_id,
    groupId: data.group_id,
    groupName: data.group_name,
    year: data.year,
    monthsLabel: data.months_label,
    allocatedToFounding: fromHalalas(data.allocated_to_founding_halalas ?? 0),
    allocatedMonthIndices: data.allocated_month_indices,
    allocations,
    dueAmount: fromHalalas(data.due_halalas_snapshot ?? 0),
    amount: fromHalalas(data.amount_halalas),
    remainingAmount: fromHalalas(data.remaining_halalas_snapshot ?? 0),
    paymentMethod: data.payment_method,
    date: data.date,
    status: data.is_reversed || data.entry_type === 'reversal' ? 'معكوس' : data.status,
    notes: data.notes ?? '',
    recordedByUid: data.recorded_by_uid ?? undefined,
    recordedByName: data.recorded_by_name ?? undefined,
    cashTransactionId: data.cash_transaction_id ?? undefined,
    idempotencyKey: data.idempotency_key,
    createdAt: data.created_at?.toDate?.()?.toISOString(),
  };
}

function toQitta(docSnap: any): Qitta {
  const data = docSnap.data();
  const participants = (data.participants ?? []).map((p: any) => {
    const shareAmount = fromHalalas(p.share_amount_halalas ?? 0);
    const paidAmount = fromHalalas(p.paid_amount_halalas ?? 0);
    return {
      memberId: p.member_id,
      memberName: p.member_name,
      shareAmount,
      paidAmount,
      status: computeQittaParticipantStatus(paidAmount, shareAmount),
      groupId: p.group_id ?? '',
      groupName: p.group_name ?? undefined,
    };
  });
  const totalAmount = fromHalalas(data.total_amount_halalas ?? 0);
  const collectedAmount =
    data.collected_amount_halalas !== undefined
      ? fromHalalas(data.collected_amount_halalas)
      : fromHalalas(
          participants.reduce((sum: number, p: any) => sum + toHalalas(p.paidAmount), 0)
        );
  const remainingAmount =
    data.remaining_amount_halalas !== undefined
      ? fromHalalas(data.remaining_amount_halalas)
      : fromHalalas(Math.max(0, toHalalas(totalAmount) - toHalalas(collectedAmount)));
  const createdIso =
    data.bill_date ||
    data.created_at?.toDate?.()?.toISOString().split('T')[0] ||
    (typeof data.created_at === 'string' ? data.created_at.split('T')[0] : '');

  return {
    id: docSnap.id,
    name: data.name ?? '',
    reason: data.reason ?? '',
    description: data.description ?? '',
    billDate: data.bill_date ?? createdIso,
    createdAt: createdIso,
    notes: data.notes ?? '',
    totalAmount,
    collectedAmount,
    remainingAmount,
    distributionMode: data.distribution_mode ?? 'equal',
    status: normalizeQittaStatus(data.status),
    participants,
    createdByUid: data.created_by_uid ?? undefined,
    createdByName: data.created_by_name ?? undefined,
    updatedAt:
      data.updated_at?.toDate?.()?.toISOString() ??
      (typeof data.updated_at === 'string' ? data.updated_at : undefined),
    updatedByUid: data.updated_by_uid ?? undefined,
    updatedByName: data.updated_by_name ?? undefined,
    cancelledAt:
      data.cancelled_at?.toDate?.()?.toISOString() ??
      (typeof data.cancelled_at === 'string' ? data.cancelled_at : undefined),
    cancelledByUid: data.cancelled_by_uid ?? undefined,
    cancelledByName: data.cancelled_by_name ?? undefined,
    cancellationReason: data.cancellation_reason ?? undefined,
    idempotencyKey: data.idempotency_key ?? undefined,
  };
}

function toQittaPayment(docSnap: any): QittaPayment {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    receiptNumber: data.receipt_number ?? '',
    qittaId: data.qitta_id ?? '',
    qittaNameSnapshot: data.qitta_name_snapshot ?? '',
    memberId: data.member_id ?? '',
    memberNameSnapshot: data.member_name_snapshot ?? '',
    groupId: data.group_id ?? '',
    amount: fromHalalas(data.amount_halalas ?? 0),
    amountHalalas: Number(data.amount_halalas ?? 0),
    shareAmountSnapshot: fromHalalas(data.share_amount_halalas_snapshot ?? 0),
    paidBeforeSnapshot: fromHalalas(data.paid_before_halalas_snapshot ?? 0),
    remainingAfterSnapshot: fromHalalas(data.remaining_after_halalas_snapshot ?? 0),
    paymentDate:
      data.payment_date ||
      data.created_at?.toDate?.()?.toISOString().split('T')[0] ||
      '',
    notes: data.notes ?? '',
    recordedByUid: data.recorded_by_uid ?? '',
    recordedByName: data.recorded_by_name ?? '',
    createdAt:
      data.created_at?.toDate?.()?.toISOString() ??
      (typeof data.created_at === 'string' ? data.created_at : ''),
    idempotencyKey: data.idempotency_key ?? '',
    entryType: data.entry_type === 'reversal' ? 'reversal' : 'payment',
  };
}

function toMarriageAid(docSnap: any): MarriageAid {
  const data = docSnap.data();
  const approvedHalalas = Number(data.amount_halalas ?? 0);
  const rawDisbursedHalalas =
    data.disbursed_amount_halalas !== undefined && data.disbursed_amount_halalas !== null
      ? Number(data.disbursed_amount_halalas)
      : data.status === 'تم الصرف' || data.status === 'صُرفت بالكامل'
        ? approvedHalalas
        : 0;
  const canonicalStatus = normalizeMarriageAidStatus(
    data.status,
    approvedHalalas,
    rawDisbursedHalalas
  );
  const remainingHalalas =
    data.remaining_amount_halalas !== undefined && data.remaining_amount_halalas !== null
      ? Number(data.remaining_amount_halalas)
      : canonicalStatus === 'مرفوضة' || canonicalStatus === 'ملغاة'
        ? 0
        : Math.max(0, approvedHalalas - rawDisbursedHalalas);

  return {
    id: docSnap.id,
    requestNumber: data.request_number ?? undefined,
    memberId: data.member_id ?? '',
    memberName: data.member_name ?? '',
    nationalId: String(data.national_id ?? ''),
    birthDate: data.birth_date ?? '',
    groupId: data.group_id ?? undefined,
    groupName: data.group_name ?? undefined,
    eligibilityStatus: normalizeMarriageAidEligibility(data.eligibility_status, data.status),
    eligibilityNotes: data.eligibility_notes ?? undefined,
    eligibilityReviewedByUid: data.eligibility_reviewed_by_uid ?? undefined,
    eligibilityReviewedByName: data.eligibility_reviewed_by_name ?? undefined,
    eligibilityReviewedAt:
      data.eligibility_reviewed_at?.toDate?.()?.toISOString() ??
      (typeof data.eligibility_reviewed_at === 'string' ? data.eligibility_reviewed_at : undefined),
    amount: fromHalalas(approvedHalalas),
    disbursedAmount: fromHalalas(rawDisbursedHalalas),
    remainingAmount: fromHalalas(remainingHalalas),
    dueDate: data.due_date ?? '',
    approvalDate: data.approval_date ?? undefined,
    approvedByUid: data.approved_by_uid ?? undefined,
    approvedByName: data.approved_by_name ?? undefined,
    disbursementDate: data.last_disbursement_date ?? data.disbursement_date ?? '—',
    lastDisbursementDate: data.last_disbursement_date ?? (data.disbursement_date && data.disbursement_date !== '—' ? data.disbursement_date : undefined),
    rejectionReason: data.rejection_reason ?? undefined,
    rejectedAt:
      data.rejected_at?.toDate?.()?.toISOString() ??
      (typeof data.rejected_at === 'string' ? data.rejected_at : undefined),
    rejectedByUid: data.rejected_by_uid ?? undefined,
    rejectedByName: data.rejected_by_name ?? undefined,
    cancellationReason: data.cancellation_reason ?? undefined,
    cancelledAt:
      data.cancelled_at?.toDate?.()?.toISOString() ??
      (typeof data.cancelled_at === 'string' ? data.cancelled_at : undefined),
    cancelledByUid: data.cancelled_by_uid ?? undefined,
    cancelledByName: data.cancelled_by_name ?? undefined,
    status: canonicalStatus,
    notes: data.notes ?? '',
    repeatAidAcknowledged: Boolean(data.repeat_aid_acknowledged),
    repeatAidJustification: data.repeat_aid_justification ?? undefined,
    cashTransactionId: data.cash_transaction_id ?? undefined,
    createdByUid: data.created_by_uid ?? undefined,
    createdByName: data.created_by_name ?? undefined,
    createdAt:
      data.created_at?.toDate?.()?.toISOString() ??
      (typeof data.created_at === 'string' ? data.created_at : undefined),
    updatedAt:
      data.updated_at?.toDate?.()?.toISOString() ??
      (typeof data.updated_at === 'string' ? data.updated_at : undefined),
    updatedByUid: data.updated_by_uid ?? undefined,
    updatedByName: data.updated_by_name ?? undefined,
    idempotencyKey: data.idempotency_key ?? undefined,
  };
}

function toMarriageAidDisbursement(docSnap: any): MarriageAidDisbursement {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    voucherNumber: data.voucher_number ?? '',
    aidId: data.aid_id ?? '',
    requestNumber: data.request_number ?? undefined,
    memberId: data.member_id ?? '',
    memberNameSnapshot: data.member_name_snapshot ?? '',
    nationalIdSnapshot: data.national_id_snapshot ?? undefined,
    groupIdSnapshot: data.group_id_snapshot ?? undefined,
    groupNameSnapshot: data.group_name_snapshot ?? undefined,
    amount: fromHalalas(Number(data.amount_halalas ?? 0)),
    amountHalalas: Number(data.amount_halalas ?? 0),
    disbursementDate: data.disbursement_date ?? '',
    paymentMethod: (data.payment_method ?? 'تحويل بنكي') as PaymentMethod,
    referenceNumber: data.reference_number ?? undefined,
    notes: data.notes ?? '',
    entryType: data.entry_type === 'reversal' ? 'reversal' : 'disbursement',
    isReversed: Boolean(data.is_reversed),
    reversedAt:
      data.reversed_at?.toDate?.()?.toISOString() ??
      (typeof data.reversed_at === 'string' ? data.reversed_at : undefined),
    reversedByUid: data.reversed_by_uid ?? undefined,
    reversedByName: data.reversed_by_name ?? undefined,
    reversalReason: data.reversal_reason ?? undefined,
    reversedDisbursementId: data.reversed_disbursement_id ?? undefined,
    reversalDisbursementId: data.reversal_disbursement_id ?? undefined,
    cashTransactionId: data.cash_transaction_id ?? undefined,
    idempotencyKey: data.idempotency_key ?? '',
    recordedByUid: data.recorded_by_uid ?? undefined,
    recordedByName: data.recorded_by_name ?? undefined,
    createdAt:
      data.created_at?.toDate?.()?.toISOString() ??
      (typeof data.created_at === 'string' ? data.created_at : undefined),
  };
}

function toExpense(docSnap: any): Expense {
  const data = docSnap.data();
  const isRev = Boolean(data.is_reversed) || data.status === 'معكوس';
  return {
    id: docSnap.id,
    operationNumber: data.operation_number,
    year: data.year,
    title: data.title,
    reason: data.reason,
    category: data.category,
    amount: fromHalalas(data.amount_halalas),
    balanceBefore: fromHalalas(data.balance_before_halalas),
    balanceAfter: fromHalalas(data.balance_after_halalas),
    date: data.date,
    recordedBy: data.recorded_by,
    recordedByUid: data.recorded_by_uid ?? undefined,
    notes: data.notes ?? '',
    cashTransactionId: data.cash_transaction_id ?? undefined,
    idempotencyKey: data.idempotency_key ?? undefined,
    status: isRev ? 'معكوس' : 'نشط',
    isReversed: isRev,
    reversalReason: data.reversal_reason ?? undefined,
    reversedAt:
      data.reversed_at?.toDate?.()?.toISOString() ??
      (typeof data.reversed_at === 'string' ? data.reversed_at : undefined),
    reversedByUid: data.reversed_by_uid ?? undefined,
    reversedByName: data.reversed_by_name ?? undefined,
    reversalCashTransactionId: data.reversal_cash_transaction_id ?? undefined,
    lastEditReason: data.last_edit_reason ?? undefined,
    updatedAt:
      data.updated_at?.toDate?.()?.toISOString() ??
      (typeof data.updated_at === 'string' ? data.updated_at : undefined),
    updatedByUid: data.updated_by_uid ?? undefined,
    updatedByName: data.updated_by_name ?? undefined,
    createdAt:
      data.created_at?.toDate?.()?.toISOString() ??
      (typeof data.created_at === 'string' ? data.created_at : undefined),
  };
}

function toSettings(docSnap: any): FundSettings {
  const data = docSnap.data();
  return {
    fundName: data.fund_name,
    subName: data.sub_name,
    currency: data.currency,
    city: data.city,
    notifyOnPayment: data.notify_on_payment ?? true,
    notifyOnOverdue: data.notify_on_overdue ?? true,
    notifyOnMarriageAid: data.notify_on_marriage_aid ?? true,
    monthlyReminderDay: data.monthly_reminder_day ?? 25,
    compactTables: data.compact_tables ?? false,
    repeatMarriageAidPolicy:
      (data.repeat_marriage_aid_policy as RepeatMarriageAidPolicy | undefined) ??
      'require_confirmation',
  };
}

function toSystemUser(docSnap: any): SystemUser {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    name: data.name,
    username: data.username,
    role: data.role,
    groupId: data.group_id || undefined,
    groupName: data.group_name ?? '',
    linkedMemberId: data.linked_member_id || undefined,
    linkedMemberName: data.linked_member_name || undefined,
    permissions: (data.permissions ?? []) as PageId[],
    status: data.status,
    createdAt: data.created_at?.toDate?.()?.toISOString().split('T')[0] ?? '',
    password: undefined,
  };
}

function toMemberDirectory(docSnap: any): MemberDirectoryEntry {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    name: data.name,
    groupId: data.group_id,
    groupName: data.group_name,
    memberStatus: data.member_status,
    isEligible: data.is_eligible !== undefined ? Boolean(data.is_eligible) : true,
  };
}

function toCashTransaction(docSnap: any): CashTransaction {
  const data = docSnap.data();
  const amountHalalas = Number(data.amount_halalas ?? data.amountHalalas ?? 0);
  return {
    id: docSnap.id,
    direction: data.direction,
    category: data.category,
    amount: fromHalalas(amountHalalas),
    amountHalalas,
    date: data.date,
    year: data.year,
    memberId: data.member_id ?? undefined,
    memberName: data.member_name ?? undefined,
    groupId: data.group_id ?? undefined,
    groupName: data.group_name ?? undefined,
    sourceType: data.source_type ?? data.category,
    sourceId: data.source_id ?? '',
    sourceRef: data.source_ref ?? undefined,
    entryType:
      data.entry_type === 'reversal'
        ? 'reversal'
        : data.entry_type === 'adjustment'
          ? 'adjustment'
          : 'entry',
    status: data.status === 'معكوسة' ? 'معكوسة' : 'معتمدة',
    reversesTxId: data.reverses_tx_id ?? undefined,
    reversedByTxId: data.reversed_by_tx_id ?? undefined,
    description: data.description ?? '',
    notes: data.notes ?? '',
    recordedBy: data.recorded_by ?? '',
    recordedByUid: data.recorded_by_uid ?? undefined,
    idempotencyKey: data.idempotency_key ?? '',
    createdAt:
      data.created_at?.toDate?.()?.toISOString() ??
      (typeof data.created_at === 'string' ? data.created_at : data.created_at),
  };
}

function toDue(docSnap: any): Due {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    memberId: data.member_id,
    memberName: data.member_name,
    nationalId: data.national_id,
    groupId: data.group_id,
    groupName: data.group_name,
    year: data.year,
    type: data.type,
    monthKey: data.month_key,
    amountDue: fromHalalas(data.amount_due_halalas ?? 0),
    amountPaid: fromHalalas(data.amount_paid_halalas ?? 0),
    amountRemaining: fromHalalas(data.amount_remaining_halalas ?? 0),
    amountDueHalalas: data.amount_due_halalas ?? 0,
    amountPaidHalalas: data.amount_paid_halalas ?? 0,
    amountRemainingHalalas: data.amount_remaining_halalas ?? 0,
    status: data.status,
    originalAmountDue:
      data.original_amount_due_halalas !== undefined
        ? fromHalalas(Number(data.original_amount_due_halalas))
        : undefined,
    originalAmountDueHalalas: data.original_amount_due_halalas,
    feeAdjustedAt:
      data.fee_adjusted_at?.toDate?.()?.toISOString() ??
      (typeof data.fee_adjusted_at === 'string' ? data.fee_adjusted_at : undefined),
    feeAdjustmentReason: data.fee_adjustment_reason,
    createdAt: data.created_at?.toDate?.()?.toISOString() ?? '',
    updatedAt: data.updated_at?.toDate?.()?.toISOString() ?? '',
  };
}

function toNotification(docSnap: any): Notification {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    recipientUserId: data.recipient_user_id,
    type: data.type,
    priority: data.priority ?? 'normal',
    title: data.title,
    description: data.description,
    entityType: data.entity_type,
    entityId: data.entity_id,
    createdAt: data.created_at?.toDate?.() ?? new Date(),
    read: data.read ?? false,
    readAt: data.read_at?.toDate?.(),
    dedupeKey: data.dedupe_key,
    actionUrl: data.action_url,
    metadata: data.metadata,
  };
}

export const firestoreService = {
  async listMembers(params?: { groupId?: string }): Promise<Member[]> {
    const effectiveGroupId =
      activeActor?.role === 'رئيس المجموعة' ? activeActor.groupId : params?.groupId;
    enforceServiceAuth('member:read', params?.groupId ?? effectiveGroupId);
    const membersRef = collection(db, 'members');
    let q = query(membersRef, orderBy('serial'));
    if (effectiveGroupId) {
      q = query(membersRef, where('group_id', '==', effectiveGroupId), orderBy('serial'));
    }
    const snap = await getDocs(q);
    return snap.docs.map(toMember);
  },

  async listGroups(): Promise<Group[]> {
    enforceServiceAuth('group:read');
    if (activeActor?.role === 'رئيس المجموعة') {
      if (!activeActor.groupId) return [];
      const ownGroup = await this.getGroupById(activeActor.groupId);
      return ownGroup ? [ownGroup] : [];
    }
    const groupsRef = collection(db, 'groups');
    const q = query(groupsRef, orderBy('created_at', 'desc'));
    const snap = await getDocs(q);
    return snap.docs
      .filter((d) => d.data().status !== 'معطلة')
      .map(toGroup);
  },

  async getGroupById(groupId: string): Promise<Group | null> {
    enforceServiceAuth('group:read', groupId);
    const snap = await getDoc(doc(db, 'groups', groupId));
    if (!snap.exists() || snap.data().status === 'معطلة') return null;
    return toGroup(snap);
  },

  async listYearConfigs(): Promise<YearConfig[]> {
    if (!activeActor && !auth.currentUser) {
      throw new Error('غير مصرح: يجب تسجيل الدخول.');
    }
    const configsRef = collection(db, 'year_configs');
    const q = query(configsRef, orderBy('year'));
    const snap = await getDocs(q);
    return snap.docs.map(toYearConfig);
  },

  async listSubscriptions(params?: { groupId?: string }): Promise<MemberYearSubscription[]> {
    const effectiveGroupId =
      activeActor?.role === 'رئيس المجموعة' ? activeActor.groupId : params?.groupId;
    enforceServiceAuth('subscription:read', params?.groupId ?? effectiveGroupId);
    const subsRef = collection(db, 'member_subscriptions');
    let q = query(subsRef, orderBy('year', 'desc'));
    if (effectiveGroupId) {
      q = query(subsRef, where('group_id', '==', effectiveGroupId), orderBy('year', 'desc'));
    }
    const snap = await getDocs(q);
    return snap.docs.map(toSubscription);
  },

  async listPayments(params?: { groupId?: string }): Promise<PaymentRecord[]> {
    const effectiveGroupId =
      activeActor?.role === 'رئيس المجموعة' ? activeActor.groupId : params?.groupId;
    enforceServiceAuth('payment:read', params?.groupId ?? effectiveGroupId);
    const paymentsRef = collection(db, 'payments');
    let q = query(paymentsRef, orderBy('date', 'desc'));
    if (effectiveGroupId) {
      q = query(paymentsRef, where('group_id', '==', effectiveGroupId), orderBy('date', 'desc'));
    }
    const snap = await getDocs(q);
    return snap.docs.map(toPayment);
  },

  async listPaymentsPaginated(options: {
    pageSize?: number;
    startAfterDoc?: DocumentSnapshot;
    filters?: {
      search?: string;
      yearFilter?: string;
      groupFilter?: string;
      statusFilter?: string;
    };
  } = {}): Promise<{ payments: PaymentRecord[]; lastDoc: DocumentSnapshot | null; hasMore: boolean }> {
    enforceServiceAuth('payment:read');
    const { pageSize = 25, startAfterDoc } = options;

    const constraints: any[] = [];
    if (activeActor?.role === 'رئيس المجموعة' && activeActor.groupId) {
      constraints.push(where('group_id', '==', activeActor.groupId));
    }
    constraints.push(orderBy('date', 'desc'));

    if (startAfterDoc) {
      constraints.push(startAfter(startAfterDoc));
    }
    constraints.push(limit(pageSize + 1));

    const q = query(collection(db, 'payments'), ...constraints);
    const snap = await getDocs(q);

    const docs = snap.docs;
    const hasMore = docs.length > pageSize;
    const payments = docs.slice(0, pageSize).map(toPayment);
    const lastDoc = hasMore ? docs[pageSize - 1] : docs[docs.length - 1] || null;

    return { payments, lastDoc, hasMore };
  },

  async listQittat(params?: { groupId?: string }): Promise<Qitta[]> {
    enforceServiceAuth('qitta:read', params?.groupId);
    const qittatRef = collection(db, 'qittat');
    const q = query(qittatRef, orderBy('created_at', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map(toQitta);
  },

  async listQittaPayments(qittaId?: string): Promise<QittaPayment[]> {
    enforceServiceAuth('qitta:read');
    const paymentsRef = collection(db, 'qitta_payments');
    const q = qittaId
      ? query(paymentsRef, where('qitta_id', '==', qittaId), orderBy('created_at', 'desc'))
      : query(paymentsRef, orderBy('created_at', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map(toQittaPayment);
  },

  async listMarriageAids(params?: { groupId?: string }): Promise<MarriageAid[]> {
    enforceServiceAuth('marriage_aid:read', params?.groupId);
    const aidsRef = collection(db, 'marriage_aids');
    const q = query(aidsRef, orderBy('due_date', 'desc'));
    const snap = await getDocs(q);
    let items = snap.docs.map(toMarriageAid);
    if (params?.groupId) {
      items = items.filter((a) => a.groupId === params.groupId);
    }
    return items;
  },

  async listMarriageAidDisbursements(aidId?: string): Promise<MarriageAidDisbursement[]> {
    enforceServiceAuth('marriage_aid:read');
    const ref = collection(db, 'marriage_aid_disbursements');
    const q = aidId ? query(ref, where('aid_id', '==', aidId)) : query(ref);
    const snap = await getDocs(q);
    const items = snap.docs.map(toMarriageAidDisbursement);
    items.sort((a, b) => (b.createdAt || b.disbursementDate || '').localeCompare(a.createdAt || a.disbursementDate || ''));
    return items;
  },

  async listMarriageAidTransactions(): Promise<any[]> {
    enforceServiceAuth('marriage_aid:read');
    const ref = collection(db, 'marriage_aid_transactions');
    const snap = await getDocs(ref);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  },

  async listExpenses(params?: { groupId?: string }): Promise<Expense[]> {
    enforceServiceAuth('expense:read', params?.groupId);
    const expensesRef = collection(db, 'expenses');
    const q = query(expensesRef, orderBy('date', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map(toExpense);
  },

  async getSettings(): Promise<FundSettings> {
    const settingsRef = doc(db, 'fund_settings', 'default');
    const snap = await getDoc(settingsRef);
    if (snap.exists()) return toSettings(snap);
    return {
      fundName: 'صندوق الإشراف',
      subName: 'ذوي محسن',
      currency: 'ر.س',
      city: 'الرياض',
      notifyOnPayment: true,
      notifyOnOverdue: true,
      notifyOnMarriageAid: true,
      monthlyReminderDay: 25,
      compactTables: false,
      repeatMarriageAidPolicy: 'require_confirmation',
    };
  },

  async updateFundSettings(settings: FundSettings): Promise<void> {
    enforceServiceAuth('settings:manage');
    const settingsRef = doc(db, 'fund_settings', 'default');
    await setDoc(settingsRef, {
      fund_name: settings.fundName,
      sub_name: settings.subName,
      currency: settings.currency,
      city: settings.city,
      notify_on_payment: settings.notifyOnPayment,
      notify_on_overdue: settings.notifyOnOverdue,
      notify_on_marriage_aid: settings.notifyOnMarriageAid,
      monthly_reminder_day: settings.monthlyReminderDay,
      compact_tables: settings.compactTables,
      repeat_marriage_aid_policy: settings.repeatMarriageAidPolicy ?? 'require_confirmation',
      updated_at: serverTimestamp(),
    }, { merge: true });
    if (activeActor) {
      this.logAuditAction({
        action: 'settings_updated',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetEntityType: 'fund_settings',
        targetEntityId: 'default',
        details: { fundName: settings.fundName, city: settings.city },
      }).catch(() => {});
    }
  },

  async logAuditAction(entry: Omit<AuditLog, 'id' | 'timestamp'>): Promise<void> {
    const id = crypto.randomUUID();
    await setDoc(doc(db, 'audit_logs', id), {
      action: entry.action,
      performedByUid: entry.performedByUid,
      performedByName: entry.performedByName,
      performedByRole: entry.performedByRole,
      targetUserId: entry.targetUserId ?? null,
      targetEntityType: entry.targetEntityType ?? null,
      targetEntityId: entry.targetEntityId ?? null,
      details: entry.details ?? {},
      timestamp: serverTimestamp(),
    });
  },

  async listUsers(): Promise<SystemUser[]> {
    enforceServiceAuth('user:manage');
    const usersRef = collection(db, 'system_users');
    const q = query(usersRef, orderBy('created_at', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map(toSystemUser);
  },

  async listSystemUsers(): Promise<SystemUser[]> {
    return this.listUsers();
  },

  async getUserByUsername(username: string): Promise<SystemUser | null> {
    const usersRef = collection(db, 'system_users');
    const q = query(usersRef, where('username', '==', username.trim().toLowerCase()), orderBy('created_at', 'desc'), limit(1));
    const snap = await getDocs(q);
    if (snap.empty) return null;
    return toSystemUser(snap.docs[0]);
  },

  async getUserById(userId: string): Promise<SystemUser | null> {
    enforceServiceAuth('user:manage');
    const snap = await getDoc(doc(db, 'system_users', userId));
    if (!snap.exists()) return null;
    return toSystemUser(snap);
  },

  async createUser(data: Omit<SystemUser, 'id' | 'createdAt'> & { password?: string }): Promise<SystemUser> {
    enforceServiceAuth('user:manage');

    const now = new Date().toISOString().split('T')[0];
    const cleanName = data.name.trim();
    const cleanUsername = data.username.trim().toLowerCase();
    const cleanPassword = data.password?.trim() ?? '';

    if (!cleanName || !cleanUsername) {
      throw new Error('يرجى إدخال الاسم واسم المستخدم.');
    }
    if (!/^[a-z0-9._-]+$/.test(cleanUsername)) {
      throw new Error('اسم المستخدم يجب أن يحتوي على أحرف إنجليزية وأرقام فقط (بدون مسافات).');
    }
    if (cleanPassword.length < 8) {
      throw new Error('كلمة المرور يجب أن تكون 8 أحرف على الأقل.');
    }

    const existingUser = await this.getUserByUsername(cleanUsername);
    if (existingUser) {
      throw new Error('DUPLICATE_USERNAME');
    }

    let resolvedGroupId: string | null = data.role === 'مدير الصندوق' ? null : (data.groupId?.trim() || null);
    let resolvedGroupName = data.role === 'مدير الصندوق' ? 'جميع المجموعات' : (data.groupName ?? '');
    let groupDocData: Record<string, any> | null = null;

    if (data.role === 'رئيس المجموعة') {
      if (!resolvedGroupId) {
        throw new Error('يرجى تحديد المجموعة التابعة لرئيس المجموعة.');
      }
      const groupSnap = await getDoc(doc(db, 'groups', resolvedGroupId));
      if (!groupSnap.exists() || groupSnap.data().status === 'معطلة') {
        throw new Error('GROUP_NOT_FOUND');
      }
      groupDocData = groupSnap.data();
      resolvedGroupName = groupDocData.name ?? resolvedGroupName;

      if ((data.status ?? 'نشط') === 'نشط') {
        const existingLeadersSnap = await getDocs(
          query(
            collection(db, 'system_users'),
            where('group_id', '==', resolvedGroupId),
            where('role', '==', 'رئيس المجموعة'),
            where('status', '==', 'نشط')
          )
        );
        if (!existingLeadersSnap.empty) {
          throw new Error('GROUP_ALREADY_HAS_LEADER');
        }
        if (groupDocData.leader_user_id) {
          const boundUserSnap = await getDoc(doc(db, 'system_users', groupDocData.leader_user_id));
          if (
            boundUserSnap.exists() &&
            boundUserSnap.data().role === 'رئيس المجموعة' &&
            boundUserSnap.data().status === 'نشط'
          ) {
            throw new Error('GROUP_ALREADY_HAS_LEADER');
          }
        }
      }
    } else if (data.role === 'مسؤول القطات') {
      resolvedGroupId = null;
      resolvedGroupName = '';
    }

    let linkedMemberId = data.linkedMemberId?.trim() || undefined;
    let linkedMemberName = data.linkedMemberName?.trim() || undefined;
    if (data.role === 'مسؤول القطات') {
      if (!linkedMemberId) {
        throw new Error('يجب ربط حساب مسؤول القطات بعضو مسجل ونشط في الصندوق.');
      }
      const memberSnap = await getDoc(doc(db, 'members', linkedMemberId));
      if (!memberSnap.exists()) {
        throw new Error('العضو المرتبط غير موجود في سجلات الصندوق.');
      }
      const memberData = memberSnap.data();
      if (memberData.member_status !== 'نشط') {
        throw new Error('لا يمكن ربط مسؤول القطات بعضو موقوف.');
      }
      linkedMemberName = memberData.name || linkedMemberName || '';

      // Enforce single active Qitta Manager rule: deactivate any previously active Qitta manager
      const activeQittaQuery = query(
        collection(db, 'system_users'),
        where('role', '==', 'مسؤول القطات'),
        where('status', '==', 'نشط')
      );
      const activeQittaSnap = await getDocs(activeQittaQuery);
      for (const prevDoc of activeQittaSnap.docs) {
        const prevData = prevDoc.data();
        await updateDoc(prevDoc.ref, {
          status: 'معطل',
          sessions_revoked_at: serverTimestamp(),
          updated_at: serverTimestamp(),
        });
        if (activeActor) {
          this.logAuditAction({
            action: 'qitta_manager_transferred',
            performedByUid: activeActor.id,
            performedByName: activeActor.name,
            performedByRole: activeActor.role,
            targetUserId: prevDoc.id,
            targetEntityType: 'system_user',
            targetEntityId: prevDoc.id,
            details: {
              previousManagerName: prevData.name ?? '',
              previousLinkedMemberId: prevData.linked_member_id ?? null,
              newManagerName: cleanName,
              newLinkedMemberId: linkedMemberId ?? null,
            },
          }).catch(() => {});
        }
      }
    } else {
      linkedMemberId = undefined;
      linkedMemberName = undefined;
    }

    const sanitizedPermissions = sanitizePermissionsForRole(data.role, data.permissions ?? []);
    const passwordHash = await hashPassword(cleanPassword);

    const baseEmail = `${cleanUsername}@supervision-fund.local`;
    let usedEmail = baseEmail;
    let firebaseUid: string;

    // IMPORTANT: Use secondary Firebase Auth instance so Admin's active session is never overwritten
    const secondaryAuth = getSecondaryAuth();
    try {
      try {
        const userCredential = await createUserWithEmailAndPassword(secondaryAuth, usedEmail, cleanPassword);
        firebaseUid = userCredential.user.uid;
      } catch (authError: any) {
        if (authError.code === 'auth/operation-not-allowed' || authError.code === 'auth/configuration-not-found') {
          throw new Error('يرجى تفعيل مزود Email/Password في Firebase Console أولاً لإنشاء مستخدمين بكلمة مرور.');
        }
        if (authError.code === 'auth/email-already-in-use') {
          try {
            const cred = await signInWithEmailAndPassword(secondaryAuth, usedEmail, cleanPassword);
            firebaseUid = cred.user.uid;
          } catch {
            usedEmail = `${cleanUsername}+${Date.now()}@supervision-fund.local`;
            const cred = await createUserWithEmailAndPassword(secondaryAuth, usedEmail, cleanPassword);
            firebaseUid = cred.user.uid;
          }
        } else {
          throw authError;
        }
      }

      const nextStatus = data.status ?? 'نشط';
      const userData: Record<string, any> = {
        name: cleanName,
        username: cleanUsername,
        role: data.role,
        group_id: resolvedGroupId,
        group_name: resolvedGroupName,
        linked_member_id: linkedMemberId ?? null,
        linked_member_name: linkedMemberName ?? null,
        permissions: sanitizedPermissions,
        status: nextStatus,
        password_hash: passwordHash,
        must_change_password: false,
        sessions_revoked_at: null,
        created_at: serverTimestamp(),
      };
      if (usedEmail !== baseEmail) {
        userData.firebase_auth_email = usedEmail;
      }

      const batch = writeBatch(db);
      batch.set(doc(db, 'system_users', firebaseUid), userData);

      if (data.role === 'رئيس المجموعة' && nextStatus === 'نشط' && resolvedGroupId) {
        const groupUpdate: Record<string, any> = {
          leader_user_id: firebaseUid,
          updated_at: serverTimestamp(),
        };
        if (!groupDocData?.leader_id) {
          groupUpdate.leader_name = cleanName;
        }
        batch.update(doc(db, 'groups', resolvedGroupId), groupUpdate);
      }

      await batch.commit();

      const user: SystemUser = {
        id: firebaseUid,
        name: cleanName,
        username: cleanUsername,
        role: data.role,
        groupId: resolvedGroupId ?? undefined,
        groupName: resolvedGroupName,
        linkedMemberId,
        linkedMemberName,
        permissions: sanitizedPermissions,
        status: nextStatus,
        createdAt: now,
      };

      if (activeActor) {
        this.logAuditAction({
          action: 'user_created',
          performedByUid: activeActor.id,
          performedByName: activeActor.name,
          performedByRole: activeActor.role,
          targetUserId: firebaseUid,
          targetEntityType: 'system_user',
          targetEntityId: firebaseUid,
          details: {
            username: cleanUsername,
            role: data.role,
            groupId: resolvedGroupId,
            linkedMemberId: linkedMemberId ?? null,
          },
        }).catch(() => {});
      }

      return user;
    } finally {
      await signOut(secondaryAuth).catch(() => {});
    }
  },

  async updateUser(id: string, data: Partial<SystemUser> & { password?: string }): Promise<void> {
    enforceServiceAuth('user:manage');

    const userRef = doc(db, 'system_users', id);
    const userSnap = await getDoc(userRef);
    if (!userSnap.exists()) {
      throw new Error('المستخدم غير موجود.');
    }

    const existing = userSnap.data();

    if (existing.role === 'مدير الصندوق') {
      if (data.role !== undefined && data.role !== 'مدير الصندوق') {
        throw new Error('FUND_MANAGER_ROLE_IMMUTABLE');
      }
      if (data.status !== undefined && data.status !== 'نشط') {
        throw new Error('FUND_MANAGER_CANNOT_DISABLE');
      }
      if (data.permissions !== undefined) {
        const criticalPerms: PageId[] = ['dashboard', 'members', 'groups', 'subscriptions', 'payments', 'overdue', 'qittat', 'marriage-aid', 'expenses', 'reports', 'users', 'settings'];
        const missingCritical = criticalPerms.filter(p => !data.permissions!.includes(p));
        if (missingCritical.length > 0) {
          throw new Error('FUND_MANAGER_CRITICAL_PERMISSIONS_REQUIRED');
        }
      }
    }

    const nextRole = data.role ?? existing.role;
    const nextStatus = data.status ?? existing.status;

    // Username is immutable after creation so Firestore stays synced with Firebase Auth email

    const previousGroupId: string | null = existing.group_id || null;
    const requestedGroupId: string | null =
      nextRole === 'مدير الصندوق' || nextRole === 'مسؤول القطات'
        ? null
        : data.groupId !== undefined
          ? (data.groupId?.trim() || null)
          : previousGroupId;

    let resolvedGroupName =
      nextRole === 'مدير الصندوق'
        ? 'جميع المجموعات'
        : nextRole === 'مسؤول القطات'
          ? ''
          : (data.groupName ?? existing.group_name ?? '');
    let targetGroupData: Record<string, any> | null = null;

    if (nextRole === 'رئيس المجموعة') {
      if (!requestedGroupId) {
        throw new Error('يرجى تحديد المجموعة التابعة لرئيس المجموعة.');
      }
      const groupSnap = await getDoc(doc(db, 'groups', requestedGroupId));
      if (!groupSnap.exists() || groupSnap.data().status === 'معطلة') {
        throw new Error('GROUP_NOT_FOUND');
      }
      targetGroupData = groupSnap.data();
      resolvedGroupName = targetGroupData.name ?? resolvedGroupName;

      if (nextStatus === 'نشط') {
        const existingLeadersSnap = await getDocs(
          query(
            collection(db, 'system_users'),
            where('group_id', '==', requestedGroupId),
            where('role', '==', 'رئيس المجموعة'),
            where('status', '==', 'نشط')
          )
        );
        const conflictUser = existingLeadersSnap.docs.find((d) => d.id !== id);
        if (conflictUser) {
          throw new Error('GROUP_ALREADY_HAS_LEADER');
        }
        if (targetGroupData.leader_user_id && targetGroupData.leader_user_id !== id) {
          const boundSnap = await getDoc(doc(db, 'system_users', targetGroupData.leader_user_id));
          if (
            boundSnap.exists() &&
            boundSnap.data().role === 'رئيس المجموعة' &&
            boundSnap.data().status === 'نشط'
          ) {
            throw new Error('GROUP_ALREADY_HAS_LEADER');
          }
        }
      }
    }

    let nextLinkedMemberId: string | null =
      data.linkedMemberId !== undefined ? (data.linkedMemberId || null) : (existing.linked_member_id || null);
    let nextLinkedMemberName: string | null =
      data.linkedMemberName !== undefined ? (data.linkedMemberName || null) : (existing.linked_member_name || null);

    if (nextRole === 'مسؤول القطات') {
      if (!nextLinkedMemberId) {
        throw new Error('يجب ربط حساب مسؤول القطات بعضو مسجل ونشط في الصندوق.');
      }
      const memberSnap = await getDoc(doc(db, 'members', nextLinkedMemberId));
      if (!memberSnap.exists()) {
        throw new Error('العضو المرتبط غير موجود في سجلات الصندوق.');
      }
      const memberData = memberSnap.data();
      if (memberData.member_status !== 'نشط') {
        throw new Error('لا يمكن ربط مسؤول القطات بعضو موقوف.');
      }
      nextLinkedMemberName = memberData.name || nextLinkedMemberName || '';

      if (nextStatus === 'نشط') {
        const activeQittaQuery = query(
          collection(db, 'system_users'),
          where('role', '==', 'مسؤول القطات'),
          where('status', '==', 'نشط')
        );
        const activeQittaSnap = await getDocs(activeQittaQuery);
        for (const prevDoc of activeQittaSnap.docs) {
          if (prevDoc.id !== id) {
            const prevData = prevDoc.data();
            await updateDoc(prevDoc.ref, {
              status: 'معطل',
              sessions_revoked_at: serverTimestamp(),
              updated_at: serverTimestamp(),
            });
            if (activeActor) {
              this.logAuditAction({
                action: 'qitta_manager_transferred',
                performedByUid: activeActor.id,
                performedByName: activeActor.name,
                performedByRole: activeActor.role,
                targetUserId: prevDoc.id,
                targetEntityType: 'system_user',
                targetEntityId: id,
                details: {
                  previousManagerId: prevDoc.id,
                  previousManagerName: prevData.name ?? '',
                  newManagerId: id,
                  newManagerName: data.name ?? existing.name ?? '',
                  newLinkedMemberId: nextLinkedMemberId,
                },
              }).catch(() => {});
            }
          }
        }
      }
    } else {
      nextLinkedMemberId = null;
      nextLinkedMemberName = null;
    }

    const nextName = data.name !== undefined ? data.name.trim() : (existing.name ?? '');
    const updateData: Record<string, any> = { updated_at: serverTimestamp() };
    if (data.name !== undefined) updateData.name = nextName;
    if (data.role !== undefined) updateData.role = data.role;
    updateData.group_id = requestedGroupId;
    updateData.group_name = resolvedGroupName;
    updateData.linked_member_id = nextLinkedMemberId;
    updateData.linked_member_name = nextLinkedMemberName;

    const rawPerms = (data.permissions ?? existing.permissions ?? []) as PageId[];
    updateData.permissions = sanitizePermissionsForRole(nextRole, rawPerms);

    if (data.status !== undefined) updateData.status = data.status;

    const roleChanged = data.role !== undefined && data.role !== existing.role;
    const groupChanged = requestedGroupId !== previousGroupId;
    if (data.status === 'معطل' || roleChanged || groupChanged) {
      updateData.sessions_revoked_at = serverTimestamp();
    } else if (data.status === 'نشط' && existing.status === 'معطل') {
      updateData.sessions_revoked_at = null;
    }

    const ledGroupsSnap = await getDocs(
      query(collection(db, 'groups'), where('leader_user_id', '==', id))
    );

    const batch = writeBatch(db);
    batch.update(userRef, updateData);

    // Clear old group leader_user_id references if disabled, role changed away from group leader, or moved to another group
    ledGroupsSnap.docs.forEach((gDoc) => {
      const shouldKeep =
        nextRole === 'رئيس المجموعة' && nextStatus === 'نشط' && requestedGroupId === gDoc.id;
      if (!shouldKeep) {
        const gUpdate: Record<string, any> = {
          leader_user_id: null,
          updated_at: serverTimestamp(),
        };
        if (!gDoc.data().leader_id) {
          gUpdate.leader_name = '';
        }
        batch.update(gDoc.ref, gUpdate);
      } else if (!gDoc.data().leader_id && nextName !== existing.name) {
        batch.update(gDoc.ref, {
          leader_name: nextName,
          updated_at: serverTimestamp(),
        });
      }
    });

    // Bind new group if active group leader
    if (nextRole === 'رئيس المجموعة' && nextStatus === 'نشط' && requestedGroupId) {
      const groupUpdate: Record<string, any> = {
        leader_user_id: id,
        updated_at: serverTimestamp(),
      };
      if (!targetGroupData?.leader_id) {
        groupUpdate.leader_name = nextName;
      }
      batch.update(doc(db, 'groups', requestedGroupId), groupUpdate);
    }

    await batch.commit();

    if (activeActor) {
      this.logAuditAction({
        action: data.status === 'معطل' ? 'user_disabled' : data.status === 'نشط' && existing.status === 'معطل' ? 'user_enabled' : 'user_updated',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetUserId: id,
        targetEntityType: 'system_user',
        targetEntityId: id,
        details: {
          role: nextRole,
          status: nextStatus,
          groupId: requestedGroupId,
          linkedMemberId: nextLinkedMemberId,
        },
      }).catch(() => {});
    }
  },

  async createMember(data: Omit<Member, 'id' | 'serial'>): Promise<Member> {
    enforceServiceAuth('member:write', data.groupId);
    const cleanName = String(data.name ?? '').trim();
    const cleanNationalId = String(data.nationalId ?? '').trim();
    const cleanBirthDate = String(data.birthDate ?? '').trim();
    const cleanGroupId = String(data.groupId ?? '').trim();

    if (!cleanName || cleanName.length > 120) throw new Error('INVALID_MEMBER_NAME');
    if (!cleanNationalId || cleanNationalId.length > 32) throw new Error('INVALID_NATIONAL_ID');
    if (!cleanBirthDate || cleanBirthDate > getTodayIsoDate()) {
      throw new Error('INVALID_BIRTH_DATE');
    }
    if (!cleanGroupId) throw new Error('GROUP_NOT_FOUND');

    const createdMember = await runTransaction(db, async (transaction) => {
      // Read phase first
      const counterRef = doc(db, 'counters', 'members_serial');
      const counterSnap = await transaction.get(counterRef);
      const nextSerial = (counterSnap.exists() ? counterSnap.data().value : 0) + 1;

      const existingQuery = query(
        collection(db, 'members'),
        where('national_id', '==', cleanNationalId),
        limit(1)
      );
      const existingSnap = await getDocs(existingQuery);
      if (!existingSnap.empty) {
        throw new Error('DUPLICATE_NATIONAL_ID');
      }

      const groupRef = doc(db, 'groups', cleanGroupId);
      const groupSnap = await transaction.get(groupRef);
      if (!groupSnap.exists() || groupSnap.data().status === 'معطلة') {
        throw new Error('GROUP_NOT_FOUND');
      }
      if (groupSnap.data().status === 'مؤرشفة') {
        throw new Error('GROUP_ARCHIVED');
      }
      const groupName = groupSnap.data().name ?? '';

      const id = crypto.randomUUID();
      const now = serverTimestamp();
      const nowIso = new Date().toISOString();
      const joinDate = data.joinDate || getTodayIsoDate();

      const member: Member = {
        id,
        serial: nextSerial,
        name: cleanName,
        nationalId: cleanNationalId,
        birthDate: cleanBirthDate,
        groupId: cleanGroupId,
        groupName,
        joinDate,
        createdAt: nowIso,
        memberStatus: data.memberStatus ?? 'نشط',
        subscriptionStatus: data.subscriptionStatus ?? 'متأخر',
      };

      transaction.set(doc(db, 'members', id), {
        serial: member.serial,
        name: member.name,
        national_id: member.nationalId,
        birth_date: member.birthDate,
        group_id: member.groupId,
        group_name: member.groupName,
        join_date: member.joinDate,
        member_status: member.memberStatus,
        subscription_status: member.subscriptionStatus,
        created_at: now,
      });

      transaction.set(counterRef, { value: nextSerial }, { merge: true });

      transaction.set(doc(db, 'member_directory', id), {
        name: member.name,
        group_id: member.groupId,
        group_name: member.groupName,
        member_status: member.memberStatus,
        is_eligible: isEligibleForFund(member.birthDate),
        updated_at: now,
      });

      return member;
    });

    if (activeActor) {
      this.logAuditAction({
        action: 'member_created',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetEntityType: 'members',
        targetEntityId: createdMember.id,
        details: {
          name: createdMember.name,
          nationalId: createdMember.nationalId,
          groupId: createdMember.groupId,
          groupName: createdMember.groupName,
        },
      }).catch(() => {});
    }

    return createdMember;
  },

  async updateMember(id: string, data: Partial<Member>): Promise<void> {
    enforceServiceAuth('member:write', data.groupId);
    let syncContext: {
      nameChanged: boolean;
      nationalIdChanged: boolean;
      birthDateChanged: boolean;
      groupChanged: boolean;
      finalName: string;
      finalNationalId: string;
      finalBirthDate: string;
      finalGroupId: string;
      finalGroupName: string;
    } | null = null;

    await runTransaction(db, async (transaction) => {
      const memberRef = doc(db, 'members', id);
      const memberSnap = await transaction.get(memberRef);
      if (!memberSnap.exists()) {
        throw new Error('MEMBER_NOT_FOUND');
      }

      const updateData: any = { updated_at: serverTimestamp() };
      const currentData = memberSnap.data();

      if (data.name !== undefined) {
        const cleanName = String(data.name).trim();
        if (!cleanName || cleanName.length > 120) throw new Error('INVALID_MEMBER_NAME');
        updateData.name = cleanName;
      }
      if (data.nationalId !== undefined) {
        const cleanNationalId = String(data.nationalId).trim();
        if (!cleanNationalId || cleanNationalId.length > 32) throw new Error('INVALID_NATIONAL_ID');
        const existingQuery = query(
          collection(db, 'members'),
          where('national_id', '==', cleanNationalId),
          limit(1)
        );
        const existingSnap = await getDocs(existingQuery);
        if (!existingSnap.empty && existingSnap.docs[0].id !== id) {
          throw new Error('DUPLICATE_NATIONAL_ID');
        }
        updateData.national_id = cleanNationalId;
      }
      if (data.birthDate !== undefined) {
        const cleanBirthDate = String(data.birthDate).trim();
        if (!cleanBirthDate || cleanBirthDate > getTodayIsoDate()) {
          throw new Error('INVALID_BIRTH_DATE');
        }
        updateData.birth_date = cleanBirthDate;
      }
      if (data.groupId !== undefined) {
        const cleanGroupId = String(data.groupId).trim();
        if (!cleanGroupId) {
          throw new Error('GROUP_NOT_FOUND');
        }
        const groupRef = doc(db, 'groups', cleanGroupId);
        const groupSnap = await transaction.get(groupRef);
        if (!groupSnap.exists() || groupSnap.data().status === 'معطلة') {
          throw new Error('GROUP_NOT_FOUND');
        }
        if (cleanGroupId !== currentData.group_id && groupSnap.data().status === 'مؤرشفة') {
          throw new Error('GROUP_ARCHIVED');
        }
        updateData.group_id = cleanGroupId;
        updateData.group_name = groupSnap.data().name ?? '';
      }
      if (data.memberStatus !== undefined) updateData.member_status = data.memberStatus;
      if (data.subscriptionStatus !== undefined) updateData.subscription_status = data.subscriptionStatus;

      transaction.update(memberRef, updateData);

      const updatedData = { ...currentData, ...updateData };
      transaction.set(doc(db, 'member_directory', id), {
        name: updatedData.name,
        group_id: updatedData.group_id,
        group_name: updatedData.group_name,
        member_status: updatedData.member_status,
        is_eligible: isEligibleForFund(updatedData.birth_date || ''),
        updated_at: serverTimestamp(),
      }, { merge: true });

      syncContext = {
        nameChanged: (updatedData.name ?? '') !== (currentData.name ?? ''),
        nationalIdChanged: String(updatedData.national_id ?? '') !== String(currentData.national_id ?? ''),
        birthDateChanged: (updatedData.birth_date ?? '') !== (currentData.birth_date ?? ''),
        groupChanged: (updatedData.group_id ?? '') !== (currentData.group_id ?? ''),
        finalName: updatedData.name ?? '',
        finalNationalId: String(updatedData.national_id ?? ''),
        finalBirthDate: updatedData.birth_date ?? '',
        finalGroupId: updatedData.group_id ?? '',
        finalGroupName: updatedData.group_name ?? '',
      };
    });

    if (syncContext) {
      const ctx = syncContext as {
        nameChanged: boolean;
        nationalIdChanged: boolean;
        birthDateChanged: boolean;
        groupChanged: boolean;
        finalName: string;
        finalNationalId: string;
        finalBirthDate: string;
        finalGroupId: string;
        finalGroupName: string;
      };
      const needsDocPropagation =
        ctx.nameChanged || ctx.nationalIdChanged || ctx.birthDateChanged || ctx.groupChanged;

      if (needsDocPropagation) {
        const [
          duesSnap,
          subsSnap,
          paymentsSnap,
          aidsSnap,
          aidDisbSnap,
          cashTxSnap,
          ledGroupsSnap,
          linkedUsersSnap,
          qittatSnap,
        ] = await Promise.all([
          getDocs(query(collection(db, 'dues'), where('member_id', '==', id))),
          ctx.groupChanged
            ? getDocs(query(collection(db, 'member_subscriptions'), where('member_id', '==', id)))
            : Promise.resolve(null),
          getDocs(query(collection(db, 'payments'), where('member_id', '==', id))),
          ctx.nameChanged || ctx.nationalIdChanged || ctx.birthDateChanged || ctx.groupChanged
            ? getDocs(query(collection(db, 'marriage_aids'), where('member_id', '==', id)))
            : Promise.resolve(null),
          ctx.nameChanged || ctx.nationalIdChanged || ctx.groupChanged
            ? getDocs(query(collection(db, 'marriage_aid_disbursements'), where('member_id', '==', id)))
            : Promise.resolve(null),
          ctx.nameChanged || ctx.groupChanged
            ? getDocs(query(collection(db, 'cash_transactions'), where('member_id', '==', id)))
            : Promise.resolve(null),
          ctx.nameChanged
            ? getDocs(query(collection(db, 'groups'), where('leader_id', '==', id)))
            : Promise.resolve(null),
          ctx.nameChanged
            ? getDocs(query(collection(db, 'system_users'), where('linked_member_id', '==', id)))
            : Promise.resolve(null),
          ctx.nameChanged || ctx.groupChanged
            ? getDocs(collection(db, 'qittat'))
            : Promise.resolve(null),
        ]);

        const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];

        duesSnap.docs.forEach((dDoc) => {
          ops.push((batch) =>
            batch.update(dDoc.ref, {
              member_name: ctx.finalName,
              national_id: ctx.finalNationalId,
              group_id: ctx.finalGroupId,
              group_name: ctx.finalGroupName,
              updated_at: serverTimestamp(),
            })
          );
        });

        subsSnap?.docs.forEach((sDoc) => {
          ops.push((batch) =>
            batch.update(sDoc.ref, {
              group_id: ctx.finalGroupId,
              updated_at: serverTimestamp(),
            })
          );
        });

        paymentsSnap.docs.forEach((pDoc) => {
          ops.push((batch) =>
            batch.update(pDoc.ref, {
              member_name: ctx.finalName,
              national_id: ctx.finalNationalId,
              group_id: ctx.finalGroupId,
              group_name: ctx.finalGroupName,
              updated_at: serverTimestamp(),
            })
          );
        });

        aidsSnap?.docs.forEach((aDoc) => {
          ops.push((batch) =>
            batch.update(aDoc.ref, {
              member_name: ctx.finalName,
              national_id: ctx.finalNationalId,
              birth_date: ctx.finalBirthDate,
              group_id: ctx.finalGroupId,
              group_name: ctx.finalGroupName,
              updated_at: serverTimestamp(),
            })
          );
        });

        aidDisbSnap?.docs.forEach((adDoc) => {
          ops.push((batch) =>
            batch.update(adDoc.ref, {
              member_name_snapshot: ctx.finalName,
              national_id_snapshot: ctx.finalNationalId,
              group_id_snapshot: ctx.finalGroupId,
              group_name_snapshot: ctx.finalGroupName,
              updated_at: serverTimestamp(),
            })
          );
        });

        cashTxSnap?.docs.forEach((cDoc) => {
          ops.push((batch) =>
            batch.update(cDoc.ref, {
              member_name: ctx.finalName,
              group_id: ctx.finalGroupId,
              group_name: ctx.finalGroupName,
              updated_at: serverTimestamp(),
            })
          );
        });

        ledGroupsSnap?.docs.forEach((gDoc) => {
          ops.push((batch) =>
            batch.update(gDoc.ref, {
              leader_name: ctx.finalName,
              updated_at: serverTimestamp(),
            })
          );
        });

        linkedUsersSnap?.docs.forEach((uDoc) => {
          ops.push((batch) =>
            batch.update(uDoc.ref, {
              linked_member_name: ctx.finalName,
              updated_at: serverTimestamp(),
            })
          );
        });

        qittatSnap?.docs.forEach((qDoc) => {
          const participants = qDoc.data().participants;
          if (!Array.isArray(participants)) return;
          let matched = false;
          const nextParticipants = participants.map((p: any) => {
            if (p.member_id !== id) return p;
            matched = true;
            return {
              ...p,
              member_name: ctx.finalName,
              group_id: ctx.finalGroupId,
              ...(p.group_name !== undefined ? { group_name: ctx.finalGroupName } : {}),
            };
          });
          if (matched) {
            ops.push((batch) =>
              batch.update(qDoc.ref, {
                participants: nextParticipants,
                updated_at: serverTimestamp(),
              })
            );
          }
        });

        await commitBatchedOps(ops);
      }
    }

    if (activeActor) {
      this.logAuditAction({
        action: 'member_updated',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetEntityType: 'members',
        targetEntityId: id,
        details: {
          name: data.name,
          nationalId: data.nationalId,
          groupId: data.groupId,
          memberStatus: data.memberStatus,
        },
      }).catch(() => {});
    }
  },

  async toggleArchiveMember(id: string): Promise<'نشط' | 'موقوف'> {
    enforceServiceAuth('member:write');
    let nextStatusResult: 'نشط' | 'موقوف' = 'موقوف';
    let memberName = '';
    await runTransaction(db, async (transaction) => {
      const memberRef = doc(db, 'members', id);
      const memberSnap = await transaction.get(memberRef);
      if (!memberSnap.exists()) {
        throw new Error('MEMBER_NOT_FOUND');
      }
      const memberData = memberSnap.data();
      const current = memberData.member_status;
      memberName = memberData.name ?? '';
      const nextStatus: 'نشط' | 'موقوف' = current === 'نشط' ? 'موقوف' : 'نشط';
      nextStatusResult = nextStatus;
      transaction.update(memberRef, { member_status: nextStatus, updated_at: serverTimestamp() });

      const cleanDirName = String(memberData.name ?? '').trim();
      const cleanDirGroupId = String(memberData.group_id ?? '').trim();
      if (cleanDirName && cleanDirGroupId) {
        transaction.set(doc(db, 'member_directory', id), {
          name: cleanDirName,
          group_id: cleanDirGroupId,
          group_name: String(memberData.group_name ?? '').trim(),
          member_status: nextStatus,
          is_eligible: isEligibleForFund(memberData.birth_date || ''),
          updated_at: serverTimestamp(),
        });
      }
    });

    if (activeActor) {
      this.logAuditAction({
        action: nextStatusResult === 'موقوف' ? 'member_archived' : 'member_restored',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetEntityType: 'members',
        targetEntityId: id,
        details: { name: memberName, nextStatus: nextStatusResult },
      }).catch(() => {});
    }
    return nextStatusResult;
  },

  async deleteMemberIfUnlinked(id: string): Promise<void> {
    enforceServiceAuth('member:write');
    const memberRef = doc(db, 'members', id);
    const memberSnap = await getDoc(memberRef);
    if (!memberSnap.exists()) {
      throw new Error('MEMBER_NOT_FOUND');
    }

    const memberName = memberSnap.data().name ?? '';

    const [
      paymentsSnap,
      duesSnap,
      aidsSnap,
      leaderGroupsSnap,
      cashTxSnap,
      linkedUsersSnap,
      subsSnap,
      qittatSnap,
    ] = await Promise.all([
      getDocs(query(collection(db, 'payments'), where('member_id', '==', id), limit(1))),
      getDocs(query(collection(db, 'dues'), where('member_id', '==', id), limit(1))),
      getDocs(query(collection(db, 'marriage_aids'), where('member_id', '==', id), limit(1))),
      getDocs(query(collection(db, 'groups'), where('leader_id', '==', id), limit(1))),
      getDocs(query(collection(db, 'cash_transactions'), where('member_id', '==', id), limit(1))),
      getDocs(query(collection(db, 'system_users'), where('linked_member_id', '==', id), limit(1))),
      getDocs(query(collection(db, 'member_subscriptions'), where('member_id', '==', id))),
      getDocs(collection(db, 'qittat')),
    ]);

    if (
      !paymentsSnap.empty ||
      !duesSnap.empty ||
      !aidsSnap.empty ||
      !leaderGroupsSnap.empty ||
      !cashTxSnap.empty ||
      !linkedUsersSnap.empty
    ) {
      throw new Error('MEMBER_HAS_RECORDS');
    }

    const hasQittaParticipation = qittatSnap.docs.some((qDoc) => {
      const participants = qDoc.data().participants;
      return Array.isArray(participants) && participants.some((p: any) => p.member_id === id);
    });
    if (hasQittaParticipation) {
      throw new Error('MEMBER_HAS_RECORDS');
    }

    const hasPaidSubscriptionHistory = subsSnap.docs.some((sDoc) => {
      const sData = sDoc.data();
      if ((sData.founding_paid_halalas ?? 0) > 0) return true;
      if (Array.isArray(sData.month_paid_halalas) && sData.month_paid_halalas.some((v: number) => v > 0)) {
        return true;
      }
      if (Array.isArray(sData.months) && sData.months.some((st: string) => st === 'paid' || st === 'partial')) {
        return true;
      }
      return false;
    });
    if (hasPaidSubscriptionHistory) {
      throw new Error('MEMBER_HAS_RECORDS');
    }

    const batch = writeBatch(db);
    batch.delete(memberRef);
    batch.delete(doc(db, 'member_directory', id));
    subsSnap.docs.forEach((sDoc) => batch.delete(sDoc.ref));
    await batch.commit();

    if (activeActor) {
      this.logAuditAction({
        action: 'member_deleted',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetEntityType: 'members',
        targetEntityId: id,
        details: { name: memberName },
      }).catch(() => {});
    }
  },

  async createGroup(data: Omit<Group, 'id'>): Promise<Group> {
    enforceServiceAuth('group:write');
    const cleanName = String(data.name ?? '').trim();
    if (!cleanName) throw new Error('INVALID_GROUP_NAME');
    const id = crypto.randomUUID();
    const group: Group = {
      ...data,
      id,
      name: cleanName,
      description: String(data.description ?? '').trim(),
      status: data.status === 'مؤرشفة' ? 'مؤرشفة' : 'نشط',
    };
    await setDoc(doc(db, 'groups', id), {
      name: group.name,
      leader_id: group.leaderId ?? '',
      leader_user_id: group.leaderUserId ?? null,
      leader_name: group.leaderName ?? '',
      description: group.description,
      status: group.status,
      created_at: serverTimestamp(),
      updated_at: serverTimestamp(),
    });
    return group;
  },

  async updateGroup(id: string, data: Partial<Group>): Promise<void> {
    enforceServiceAuth('group:write', id);
    const payload: Record<string, any> = { updated_at: serverTimestamp() };
    if (data.name !== undefined) {
      const cleanName = String(data.name).trim();
      if (!cleanName) throw new Error('INVALID_GROUP_NAME');
      payload.name = cleanName;
    }
    if (data.description !== undefined) payload.description = String(data.description).trim();
    if (data.leaderId !== undefined) payload.leader_id = data.leaderId;
    if (data.leaderUserId !== undefined) payload.leader_user_id = data.leaderUserId ?? null;
    if (data.leaderName !== undefined) payload.leader_name = data.leaderName;
    if (data.status !== undefined) payload.status = data.status;
    await updateDoc(doc(db, 'groups', id), payload);
  },

  async createYearConfig(cfg: YearConfig): Promise<YearConfig> {
    enforceServiceAuth('subscription:write');
    const validation = validateYearConfigInput(cfg, [], { isEdit: false });
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    const normalized = validation.normalized;
    const yearRef = doc(db, 'year_configs', String(normalized.year));
    const existingSnap = await getDoc(yearRef);
    if (existingSnap.exists()) {
      throw new Error('YEAR_ALREADY_EXISTS');
    }

    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    if (normalized.isCurrent) {
      const allSnap = await getDocs(collection(db, 'year_configs'));
      allSnap.docs.forEach((d) => {
        if (d.id !== String(normalized.year) && d.data().is_current) {
          ops.push((batch) =>
            batch.update(d.ref, {
              is_current: false,
              updated_at: serverTimestamp(),
            })
          );
        }
      });
    }

    ops.push((batch) =>
      batch.set(yearRef, {
        year: normalized.year,
        founding_fee: toHalalas(normalized.foundingFee),
        monthly_fee: toHalalas(normalized.monthlyFee),
        months_count: normalized.monthsCount,
        status: normalized.status ?? 'نشطة',
        is_current: Boolean(normalized.isCurrent),
        calendar_type: normalized.calendarType ?? inferCalendarType(normalized.year),
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
      })
    );

    await commitBatchedOps(ops);

    if (activeActor) {
      this.logAuditAction({
        action: 'year_config_created',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetEntityType: 'year_configs',
        targetEntityId: String(normalized.year),
        details: {
          year: normalized.year,
          foundingFee: normalized.foundingFee,
          monthlyFee: normalized.monthlyFee,
          monthsCount: normalized.monthsCount,
          status: normalized.status,
          isCurrent: normalized.isCurrent,
        },
      }).catch(() => {});
    }

    return normalized;
  },

  async setCurrentYear(year: number): Promise<void> {
    enforceServiceAuth('subscription:write');
    const yearRef = doc(db, 'year_configs', String(year));
    const snap = await getDoc(yearRef);
    if (!snap.exists()) {
      throw new Error('YEAR_NOT_FOUND');
    }

    const allSnap = await getDocs(collection(db, 'year_configs'));
    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];

    allSnap.docs.forEach((d) => {
      if (d.id === String(year)) {
        ops.push((batch) =>
          batch.update(d.ref, {
            is_current: true,
            status: 'نشطة',
            updated_at: serverTimestamp(),
          })
        );
      } else if (d.data().is_current) {
        ops.push((batch) =>
          batch.update(d.ref, {
            is_current: false,
            updated_at: serverTimestamp(),
          })
        );
      }
    });

    const duesSnap = await getDocs(query(collection(db, 'dues'), where('year', '==', year)));
    duesSnap.docs.forEach((dueDoc) => {
      const dueData = dueDoc.data();
      const paidH = Number(dueData.amount_paid_halalas ?? 0);
      const remH = Number(dueData.amount_remaining_halalas ?? 0);
      if (paidH === 0 && remH > 0 && dueData.status === 'upcoming') {
        ops.push((batch) =>
          batch.update(dueDoc.ref, {
            status: 'overdue',
            updated_at: serverTimestamp(),
          })
        );
      }
    });

    await commitBatchedOps(ops);

    if (activeActor) {
      this.logAuditAction({
        action: 'year_config_current_changed',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetEntityType: 'year_configs',
        targetEntityId: String(year),
        details: { year },
      }).catch(() => {});
    }
  },

  async updateYearConfigStatus(year: number, status: YearStatus): Promise<void> {
    enforceServiceAuth('subscription:write');
    const yearRef = doc(db, 'year_configs', String(year));
    const snap = await getDoc(yearRef);
    if (!snap.exists()) {
      throw new Error('YEAR_NOT_FOUND');
    }

    const prevData = snap.data();
    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [
      (batch) =>
        batch.update(yearRef, {
          status,
          is_current: status === 'نشطة' ? Boolean(prevData.is_current) : false,
          updated_at: serverTimestamp(),
        }),
    ];

    if (status === 'قادمة' || status === 'نشطة') {
      const targetDueStatus: Due['status'] = status === 'قادمة' ? 'upcoming' : 'overdue';
      const duesSnap = await getDocs(query(collection(db, 'dues'), where('year', '==', year)));
      duesSnap.docs.forEach((dueDoc) => {
        const dueData = dueDoc.data();
        const paidH = Number(dueData.amount_paid_halalas ?? 0);
        const remH = Number(dueData.amount_remaining_halalas ?? 0);
        if (paidH === 0 && remH > 0 && dueData.status !== targetDueStatus && dueData.status !== 'paid') {
          ops.push((batch) =>
            batch.update(dueDoc.ref, {
              status: targetDueStatus,
              updated_at: serverTimestamp(),
            })
          );
        }
      });
    }

    await commitBatchedOps(ops);

    if (activeActor) {
      this.logAuditAction({
        action: 'year_config_status_updated',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetEntityType: 'year_configs',
        targetEntityId: String(year),
        details: { year, previousStatus: prevData.status ?? null, status },
      }).catch(() => {});
    }
  },

  async updateYearConfigSafe(
    cfg: YearConfig,
    options?: { applyToUnpaidDues?: boolean; reason?: string; yearConfigs?: YearConfig[] }
  ): Promise<{ updatedUnpaidDues: number; protectedDues: number }> {
    enforceServiceAuth('subscription:write');
    const validation = validateYearConfigInput(cfg, [], { isEdit: true });
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    const normalized = validation.normalized;
    const yearRef = doc(db, 'year_configs', String(normalized.year));
    const snap = await getDoc(yearRef);
    if (!snap.exists()) {
      throw new Error('YEAR_NOT_FOUND');
    }

    const prevCfg = toYearConfig(snap);
    await updateDoc(yearRef, {
      founding_fee: toHalalas(normalized.foundingFee),
      monthly_fee: toHalalas(normalized.monthlyFee),
      months_count: normalized.monthsCount,
      ...(cfg.status !== undefined ? { status: normalized.status } : {}),
      ...(cfg.isCurrent !== undefined ? { is_current: Boolean(normalized.isCurrent) } : {}),
      calendar_type: normalized.calendarType ?? inferCalendarType(normalized.year),
      updated_at: serverTimestamp(),
    });

    let updatedUnpaidDues = 0;
    let protectedDues = 0;

    if (options?.applyToUnpaidDues) {
      const res = await this.updateDuesForYearConfig(normalized.year, normalized, {
        reason: options.reason,
        yearConfigs: options.yearConfigs,
      });
      updatedUnpaidDues = res.updated;
      protectedDues = res.protected;
    }

    if (activeActor) {
      this.logAuditAction({
        action: 'year_config_updated',
        performedByUid: activeActor.id,
        performedByName: activeActor.name,
        performedByRole: activeActor.role,
        targetEntityType: 'year_configs',
        targetEntityId: String(normalized.year),
        details: {
          year: normalized.year,
          previousFoundingFee: prevCfg.foundingFee,
          newFoundingFee: normalized.foundingFee,
          previousMonthlyFee: prevCfg.monthlyFee,
          newMonthlyFee: normalized.monthlyFee,
          previousMonthsCount: prevCfg.monthsCount,
          newMonthsCount: normalized.monthsCount,
          applyToUnpaidDues: Boolean(options?.applyToUnpaidDues),
          updatedUnpaidDues,
          protectedDues,
          reason: options?.reason ?? '',
        },
      }).catch(() => {});
    }

    return { updatedUnpaidDues, protectedDues };
  },

  async updateYearConfig(cfg: YearConfig): Promise<void> {
    await this.updateYearConfigSafe(cfg, { applyToUnpaidDues: false });
  },

  async createPayment(payment: Omit<PaymentRecord, 'id'>): Promise<PaymentRecord> {
    enforceServiceAuth('payment:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('تسجيل المدفوعات متاح لمدير الصندوق فقط.');
    }
    const id = crypto.randomUUID();
    const cashTxId = crypto.randomUUID();
    const amountHalalas = toHalalas(payment.amount);
    if (amountHalalas <= 0) {
      throw new Error('يجب أن يكون مبلغ الدفعة أكبر من صفر.');
    }
    const idempotencyKey =
      payment.idempotencyKey || `payment_${payment.memberId}_${payment.year}_${payment.date}_${amountHalalas}_${id.slice(0, 8)}`;
    const cashIdempKey = `cash_${idempotencyKey}`;
    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name ?? payment.recordedByName ?? 'مدير الصندوق';

    const batch = writeBatch(db);
    batch.set(doc(db, 'payments', id), {
      member_id: payment.memberId,
      member_name: payment.memberName,
      national_id: payment.nationalId,
      group_id: payment.groupId ?? '',
      group_name: payment.groupName ?? '',
      year: payment.year,
      months_label: payment.monthsLabel,
      allocated_to_founding_halalas: Math.round((payment.allocatedToFounding ?? 0) * 100),
      allocated_month_indices: payment.allocatedMonthIndices ?? [],
      due_halalas_snapshot: Math.round(payment.dueAmount * 100),
      amount_halalas: amountHalalas,
      remaining_halalas_snapshot: Math.round(payment.remainingAmount * 100),
      payment_method: payment.paymentMethod,
      date: payment.date,
      status: payment.status,
      notes: payment.notes ?? '',
      entry_type: 'payment',
      is_reversed: false,
      cash_transaction_id: cashTxId,
      recorded_by_uid: actorUid,
      recorded_by_name: actorName,
      idempotency_key: idempotencyKey,
      created_at: serverTimestamp(),
    });
    batch.set(doc(db, 'cash_transactions', cashTxId), {
      direction: 'income',
      category: 'subscription',
      amount_halalas: amountHalalas,
      amountHalalas,
      date: payment.date,
      year: payment.year,
      member_id: payment.memberId,
      member_name: payment.memberName,
      group_id: payment.groupId ?? null,
      group_name: payment.groupName ?? null,
      source_type: 'subscription',
      source_id: id,
      source_ref: payment.receiptNumber ?? id.slice(0, 8),
      entry_type: 'entry',
      status: 'معتمدة',
      description: `سداد اشتراك: ${payment.memberName} - سنة ${payment.year}`,
      notes: payment.notes ?? '',
      recorded_by: actorName,
      recorded_by_uid: actorUid,
      idempotency_key: cashIdempKey,
      created_at: serverTimestamp(),
    });
    batch.set(doc(db, 'financial_transactions', idempotencyKey), {
      type: 'payment',
      reference_id: id,
      idempotency_key: idempotencyKey,
      created_at: serverTimestamp(),
    });
    batch.set(doc(db, 'financial_transactions', cashIdempKey), {
      type: 'cash_transaction',
      reference_id: cashTxId,
      idempotency_key: cashIdempKey,
      created_at: serverTimestamp(),
    });
    await batch.commit();
    return { ...payment, id, cashTransactionId: cashTxId, idempotencyKey };
  },

  async updatePayment(_payment: PaymentRecord): Promise<void> {
    enforceServiceAuth('payment:write');
    throw new Error('لا يُسمح بتعديل مبالغ السداد المسجلة مباشرة. يرجى استخدام آلية عكس القيد الموثقة ثم تسجيل دفعة جديدة.');
  },

  async createQitta(
    data: Omit<Qitta, 'id'>,
    options?: { idempotencyKey?: string }
  ): Promise<Qitta> {
    enforceServiceAuth('qitta:write');
    const totalHalalas = toHalalas(data.totalAmount);
    if (!data.name?.trim()) {
      throw new Error('يرجى إدخال اسم القطة.');
    }
    if (totalHalalas <= 0) {
      throw new Error('يجب أن يكون المبلغ الإجمالي أكبر من صفر.');
    }
    if (!data.participants || data.participants.length === 0) {
      throw new Error('يجب اختيار مشارك واحد على الأقل.');
    }

    const seenMembers = new Set<string>();
    let sharesSumHalalas = 0;
    for (const p of data.participants) {
      if (!p.memberId || seenMembers.has(p.memberId)) {
        throw new Error('لا يمكن تكرار نفس المشارك داخل القطة.');
      }
      seenMembers.add(p.memberId);
      const sH = toHalalas(p.shareAmount);
      if (sH <= 0) {
        throw new Error(`نصيب المشارك "${p.memberName}" يجب أن يكون أكبر من صفر.`);
      }
      sharesSumHalalas += sH;
    }
    if (sharesSumHalalas !== totalHalalas) {
      throw new Error('مجموع أنصبة المشاركين لا يطابق المبلغ الإجمالي للقطة.');
    }

    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name || 'مسؤول النظام';
    const actorRole = activeActor?.role || 'مسؤول القطات';
    const rawIdempKey = options?.idempotencyKey || data.idempotencyKey || crypto.randomUUID();
    const safeIdempKey = String(rawIdempKey).replace(/[^a-zA-Z0-9_\-:.]/g, '_');
    const billDate = data.billDate || data.createdAt || getTodayIsoDate();

    const created = await runTransaction(db, async (transaction) => {
      const idempRef = doc(db, 'qitta_transactions', `create_${safeIdempKey}`);
      const idempSnap = await transaction.get(idempRef);
      if (idempSnap.exists()) {
        const existingId = idempSnap.data().qitta_id;
        if (existingId) {
          const existingSnap = await transaction.get(doc(db, 'qittat', existingId));
          if (existingSnap.exists()) {
            return toQitta(existingSnap);
          }
        }
        throw new Error('تم إنشاء هذه القطة مسبقاً (منع التكرار).');
      }

      const qittaId = crypto.randomUUID();
      const qittaRef = doc(db, 'qittat', qittaId);

      const normalizedParticipants = data.participants.map((p) => {
        const shareH = toHalalas(p.shareAmount);
        return {
          member_id: p.memberId,
          member_name: p.memberName,
          group_id: p.groupId ?? '',
          group_name: p.groupName ?? '',
          share_amount_halalas: shareH,
          paid_amount_halalas: 0,
          status: 'غير مسدد',
        };
      });

      transaction.set(qittaRef, {
        name: data.name.trim(),
        reason: (data.reason || 'مصروف مشترك').trim(),
        description: (data.description || data.reason || '').trim(),
        bill_date: billDate,
        notes: (data.notes || '').trim(),
        total_amount_halalas: totalHalalas,
        collected_amount_halalas: 0,
        remaining_amount_halalas: totalHalalas,
        distribution_mode: data.distributionMode ?? 'equal',
        status: 'قيد التحصيل',
        participants: normalizedParticipants,
        created_by_uid: actorUid,
        created_by_name: actorName,
        idempotency_key: safeIdempKey,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
      });

      transaction.set(idempRef, {
        type: 'qitta_create',
        qitta_id: qittaId,
        idempotency_key: safeIdempKey,
        performed_by_uid: actorUid,
        created_at: serverTimestamp(),
      });

      const qittaResult: Qitta = {
        id: qittaId,
        name: data.name.trim(),
        reason: (data.reason || 'مصروف مشترك').trim(),
        description: (data.description || data.reason || '').trim(),
        billDate,
        createdAt: billDate,
        notes: (data.notes || '').trim(),
        totalAmount: fromHalalas(totalHalalas),
        collectedAmount: 0,
        remainingAmount: fromHalalas(totalHalalas),
        distributionMode: data.distributionMode ?? 'equal',
        status: 'قيد التحصيل',
        participants: normalizedParticipants.map((p) => ({
          memberId: p.member_id,
          memberName: p.member_name,
          groupId: p.group_id,
          groupName: p.group_name || undefined,
          shareAmount: fromHalalas(p.share_amount_halalas),
          paidAmount: 0,
          status: 'غير مسدد',
        })),
        createdByUid: actorUid,
        createdByName: actorName,
        idempotencyKey: safeIdempKey,
      };

      return qittaResult;
    });

    this.logAuditAction({
      action: 'qitta_created',
      performedByUid: actorUid,
      performedByName: actorName,
      performedByRole: actorRole,
      targetEntityType: 'qittat',
      targetEntityId: created.id,
      details: {
        name: created.name,
        totalAmount: created.totalAmount,
        participantsCount: created.participants.length,
        billDate: created.billDate,
        distributionMode: created.distributionMode,
      },
    }).catch(() => {});

    return created;
  },

  async updateQittaWithProtectionAtomic(
    qittaId: string,
    draft: QittaEditDraft,
    membersMap: Map<string, QittaMemberCandidate>,
    editReason?: string
  ): Promise<{ updatedQitta: Qitta; hasFinancialChanges: boolean }> {
    enforceServiceAuth('qitta:write');
    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name || 'مسؤول النظام';
    const actorRole = activeActor?.role || 'مسؤول القطات';

    const result = await runTransaction(db, async (transaction) => {
      const qittaRef = doc(db, 'qittat', qittaId);
      const snap = await transaction.get(qittaRef);
      if (!snap.exists()) {
        throw new Error('القطة المحددة غير موجودة.');
      }

      const existing = toQitta(snap);
      const validation = validateAndBuildQittaEditPlan(existing, draft, membersMap);
      if (!validation.ok) {
        throw new Error(validation.error);
      }

      const { plan } = validation;
      const u = plan.updatedQitta;

      const serializedParticipants = u.participants.map((p) => ({
        member_id: p.memberId,
        member_name: p.memberName,
        group_id: p.groupId ?? '',
        group_name: p.groupName ?? '',
        share_amount_halalas: toHalalas(p.shareAmount),
        paid_amount_halalas: toHalalas(p.paidAmount),
        status: computeQittaParticipantStatus(p.paidAmount, p.shareAmount),
      }));

      transaction.update(qittaRef, {
        name: u.name,
        reason: u.reason,
        description: u.description,
        bill_date: u.billDate || u.createdAt,
        notes: u.notes || '',
        total_amount_halalas: toHalalas(u.totalAmount),
        collected_amount_halalas: toHalalas(u.collectedAmount ?? 0),
        remaining_amount_halalas: toHalalas(u.remainingAmount ?? 0),
        distribution_mode: u.distributionMode ?? 'equal',
        status: normalizeQittaStatus(u.status),
        participants: serializedParticipants,
        updated_by_uid: actorUid,
        updated_by_name: actorName,
        updated_at: serverTimestamp(),
      });

      return plan;
    });

    this.logAuditAction({
      action: 'qitta_updated',
      performedByUid: actorUid,
      performedByName: actorName,
      performedByRole: actorRole,
      targetEntityType: 'qittat',
      targetEntityId: qittaId,
      details: {
        name: result.updatedQitta.name,
        hasFinancialChanges: result.hasFinancialChanges,
        oldTotalAmount: result.oldTotalAmount,
        newTotalAmount: result.newTotalAmount,
        addedMembers: result.addedMemberNames,
        removedMembers: result.removedMemberNames,
        adjustedSharesCount: result.adjustedParticipants.length,
        editReason: (editReason || '').trim() || undefined,
      },
    }).catch(() => {});

    return {
      updatedQitta: result.updatedQitta,
      hasFinancialChanges: result.hasFinancialChanges,
    };
  },

  async cancelQittaDocumentedAtomic(
    qittaId: string,
    reason: string
  ): Promise<Qitta> {
    enforceServiceAuth('qitta:write');
    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name || 'مسؤول النظام';
    const actorRole = activeActor?.role || 'مسؤول القطات';

    const updated = await runTransaction(db, async (transaction) => {
      const qittaRef = doc(db, 'qittat', qittaId);
      const snap = await transaction.get(qittaRef);
      if (!snap.exists()) {
        throw new Error('القطة المحددة غير موجودة.');
      }

      const existing = toQitta(snap);
      const check = validateQittaCancellation(existing, reason);
      if (!check.ok) {
        throw new Error(check.error);
      }

      transaction.update(qittaRef, {
        status: 'ملغاة',
        cancelled_at: serverTimestamp(),
        cancelled_by_uid: actorUid,
        cancelled_by_name: actorName,
        cancellation_reason: check.reason,
        updated_by_uid: actorUid,
        updated_by_name: actorName,
        updated_at: serverTimestamp(),
      });

      return {
        ...existing,
        status: 'ملغاة' as const,
        cancelledAt: new Date().toISOString(),
        cancelledByUid: actorUid,
        cancelledByName: actorName,
        cancellationReason: check.reason,
      };
    });

    this.logAuditAction({
      action: 'qitta_cancelled',
      performedByUid: actorUid,
      performedByName: actorName,
      performedByRole: actorRole,
      targetEntityType: 'qittat',
      targetEntityId: qittaId,
      details: {
        name: updated.name,
        reason: updated.cancellationReason,
        collectedAmountPreserved: updated.collectedAmount ?? 0,
      },
    }).catch(() => {});

    return updated;
  },

  async updateQitta(id: string, data: Partial<Qitta>): Promise<void> {
    enforceServiceAuth('qitta:write');
    const payload: Record<string, any> = { updated_at: serverTimestamp() };
    if (data.name !== undefined) payload.name = String(data.name).trim();
    if (data.reason !== undefined) payload.reason = String(data.reason).trim();
    if (data.description !== undefined) payload.description = String(data.description).trim();
    if (data.notes !== undefined) payload.notes = String(data.notes).trim();
    await updateDoc(doc(db, 'qittat', id), payload);
  },

  async recordQittaPaymentAtomic(params: {
    qittaId: string;
    memberId: string;
    amount: number;
    paymentDate?: string;
    notes?: string;
    idempotencyKey?: string;
  }): Promise<{
    qitta: Qitta;
    payment: QittaPayment;
    alreadyProcessed?: boolean;
  }> {
    enforceServiceAuth('qitta:write');
    const {
      qittaId,
      memberId,
      amount,
      paymentDate = getTodayIsoDate(),
      notes = '',
      idempotencyKey,
    } = params;

    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name || 'مسؤول القطات';
    const actorRole = activeActor?.role || 'مسؤول القطات';
    const rawIdempKey = idempotencyKey || crypto.randomUUID();
    const safeIdempKey = String(rawIdempKey).replace(/[^a-zA-Z0-9_\-:.]/g, '_');

    const txRes = await runTransaction(db, async (transaction) => {
      const idempRef = doc(db, 'qitta_transactions', `pay_${safeIdempKey}`);
      const qittaRef = doc(db, 'qittat', qittaId);

      const [idempSnap, qittaSnap] = await Promise.all([
        transaction.get(idempRef),
        transaction.get(qittaRef),
      ]);

      if (!qittaSnap.exists()) {
        throw new Error('القطة المحددة غير موجودة.');
      }
      const existingQitta = toQitta(qittaSnap);

      if (idempSnap.exists()) {
        const existingPayId = idempSnap.data().payment_id;
        if (existingPayId) {
          const existingPaySnap = await transaction.get(doc(db, 'qitta_payments', existingPayId));
          if (existingPaySnap.exists()) {
            return {
              qitta: existingQitta,
              payment: toQittaPayment(existingPaySnap),
              alreadyProcessed: true,
            };
          }
        }
        throw new Error('تم تسجيل هذه الدفعة مسبقاً (منع التكرار).');
      }

      const validation = validateQittaPaymentInput(existingQitta, memberId, amount, paymentDate);
      if (!validation.ok) {
        throw new Error(validation.error);
      }

      const { plan } = validation;
      const paymentId = crypto.randomUUID();
      const receiptNumber = generateQittaReceiptNumber(
        plan.paymentDate,
        paymentId.replace(/-/g, '').slice(0, 6)
      );

      const nextParticipants = existingQitta.participants.map((p) => {
        if (p.memberId !== memberId) {
          return {
            member_id: p.memberId,
            member_name: p.memberName,
            group_id: p.groupId ?? '',
            group_name: p.groupName ?? '',
            share_amount_halalas: toHalalas(p.shareAmount),
            paid_amount_halalas: toHalalas(p.paidAmount),
            status: computeQittaParticipantStatus(p.paidAmount, p.shareAmount),
          };
        }
        return {
          member_id: p.memberId,
          member_name: p.memberName,
          group_id: p.groupId ?? '',
          group_name: p.groupName ?? '',
          share_amount_halalas: plan.shareHalalas,
          paid_amount_halalas: plan.paidAfterHalalas,
          status: plan.nextParticipantStatus,
        };
      });

      const totalHalalas = toHalalas(existingQitta.totalAmount);
      const collectedHalalas = nextParticipants.reduce(
        (sum, p) => sum + p.paid_amount_halalas,
        0
      );
      const remainingHalalas = Math.max(0, totalHalalas - collectedHalalas);
      const nextQittaStatus = computeQittaStatus(
        nextParticipants.map((p) => ({
          shareAmount: fromHalalas(p.share_amount_halalas),
          paidAmount: fromHalalas(p.paid_amount_halalas),
        })),
        existingQitta.status
      );

      const cleanNotes = String(notes ?? '').trim();

      transaction.update(qittaRef, {
        participants: nextParticipants,
        collected_amount_halalas: collectedHalalas,
        remaining_amount_halalas: remainingHalalas,
        status: nextQittaStatus,
        updated_by_uid: actorUid,
        updated_by_name: actorName,
        updated_at: serverTimestamp(),
      });

      const paymentRef = doc(db, 'qitta_payments', paymentId);
      transaction.set(paymentRef, {
        receipt_number: receiptNumber,
        qitta_id: qittaId,
        qitta_name_snapshot: existingQitta.name,
        member_id: memberId,
        member_name_snapshot: plan.participant.memberName,
        group_id: plan.participant.groupId ?? '',
        amount_halalas: plan.amountHalalas,
        share_amount_halalas_snapshot: plan.shareHalalas,
        paid_before_halalas_snapshot: plan.paidBeforeHalalas,
        remaining_after_halalas_snapshot: plan.remainingAfterHalalas,
        payment_date: plan.paymentDate,
        notes: cleanNotes,
        recorded_by_uid: actorUid,
        recorded_by_name: actorName,
        idempotency_key: safeIdempKey,
        entry_type: 'payment',
        created_at: serverTimestamp(),
      });

      transaction.set(idempRef, {
        type: 'qitta_payment',
        qitta_id: qittaId,
        payment_id: paymentId,
        member_id: memberId,
        amount_halalas: plan.amountHalalas,
        idempotency_key: safeIdempKey,
        performed_by_uid: actorUid,
        created_at: serverTimestamp(),
      });

      const updatedQitta: Qitta = {
        ...existingQitta,
        collectedAmount: fromHalalas(collectedHalalas),
        remainingAmount: fromHalalas(remainingHalalas),
        status: nextQittaStatus,
        participants: nextParticipants.map((p) => ({
          memberId: p.member_id,
          memberName: p.member_name,
          groupId: p.group_id,
          groupName: p.group_name || undefined,
          shareAmount: fromHalalas(p.share_amount_halalas),
          paidAmount: fromHalalas(p.paid_amount_halalas),
          status: p.status,
        })),
      };

      const paymentRecord: QittaPayment = {
        id: paymentId,
        receiptNumber,
        qittaId,
        qittaNameSnapshot: existingQitta.name,
        memberId,
        memberNameSnapshot: plan.participant.memberName,
        groupId: plan.participant.groupId ?? '',
        amount: fromHalalas(plan.amountHalalas),
        amountHalalas: plan.amountHalalas,
        shareAmountSnapshot: fromHalalas(plan.shareHalalas),
        paidBeforeSnapshot: fromHalalas(plan.paidBeforeHalalas),
        remainingAfterSnapshot: fromHalalas(plan.remainingAfterHalalas),
        paymentDate: plan.paymentDate,
        notes: cleanNotes,
        recordedByUid: actorUid,
        recordedByName: actorName,
        createdAt: new Date().toISOString(),
        idempotencyKey: safeIdempKey,
        entryType: 'payment',
      };

      return {
        qitta: updatedQitta,
        payment: paymentRecord,
        alreadyProcessed: false,
      };
    });

    if (!txRes.alreadyProcessed) {
      this.logAuditAction({
        action: 'qitta_payment_recorded',
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: actorRole,
        targetEntityType: 'qittat',
        targetEntityId: qittaId,
        details: {
          qittaName: txRes.qitta.name,
          paymentId: txRes.payment.id,
          receiptNumber: txRes.payment.receiptNumber,
          memberId,
          memberName: txRes.payment.memberNameSnapshot,
          amount: txRes.payment.amount,
          remainingAfter: txRes.payment.remainingAfterSnapshot,
          paymentDate: txRes.payment.paymentDate,
          qittaStatusAfter: txRes.qitta.status,
        },
      }).catch(() => {});
    }

    return txRes;
  },

  async recordQittaPayment(qittaId: string, memberId: string, amount: number): Promise<void> {
    await this.recordQittaPaymentAtomic({ qittaId, memberId, amount });
  },

  async createMarriageAid(data: Omit<MarriageAid, 'id'>): Promise<MarriageAid> {
    const res = await this.createMarriageAidAtomic({
      memberId: data.memberId,
      amount: data.amount,
      requestDate: data.dueDate,
      eligibilityStatus: data.eligibilityStatus ?? 'مؤهل',
      eligibilityNotes: data.eligibilityNotes,
      initialStage:
        normalizeMarriageAidStatus(data.status) === 'معتمدة ولم تصرف'
          ? 'معتمدة ولم تصرف'
          : 'قيد المراجعة',
      notes: data.notes,
      repeatAidAcknowledged: data.repeatAidAcknowledged ?? true,
      repeatAidJustification: data.repeatAidJustification ?? 'تسجيل مباشر عبر الخدمة',
      idempotencyKey: data.idempotencyKey,
    });
    return res.aid;
  },

  async createMarriageAidAtomic(input: {
    memberId: string;
    amount: number;
    requestDate: string;
    approvalDate?: string;
    eligibilityStatus: MarriageAidEligibilityStatus;
    eligibilityNotes?: string;
    initialStage: 'قيد المراجعة' | 'معتمدة ولم تصرف';
    notes?: string;
    repeatAidAcknowledged?: boolean;
    repeatAidJustification?: string;
    idempotencyKey?: string;
  }): Promise<{ aid: MarriageAid; alreadyProcessed: boolean }> {
    enforceServiceAuth('marriage_aid:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('إدارة معونة الزواج متاحة لمدير الصندوق فقط.');
    }

    const approvedHalalas = toHalalas(input.amount);
    if (!Number.isFinite(input.amount) || approvedHalalas <= 0) {
      throw new Error('يجب إدخال قيمة معونة صحيحة أكبر من صفر.');
    }
    if (!isValidIsoDateString(input.requestDate)) {
      throw new Error('يرجى إدخال تاريخ طلب/استحقاق صحيح.');
    }
    if (input.initialStage === 'معتمدة ولم تصرف' && input.eligibilityStatus !== 'مؤهل') {
      throw new Error('لا يمكن اعتماد المعونة إلا إذا كانت حالة الأهلية "مؤهل".');
    }
    if (
      input.initialStage === 'معتمدة ولم تصرف' &&
      input.approvalDate &&
      !isValidIsoDateString(input.approvalDate)
    ) {
      throw new Error('يرجى إدخال تاريخ موافقة صحيح.');
    }

    const rawKey = input.idempotencyKey || `ma_create_${input.memberId}_${crypto.randomUUID()}`;
    const safeKey = String(rawKey).replace(/[^a-zA-Z0-9_\-:.]/g, '_');
    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name ?? 'مدير الصندوق';
    const todayIso = getTodayIsoDate();

    return await runTransaction(db, async (transaction) => {
      const txLockRef = doc(db, 'marriage_aid_transactions', safeKey);
      const txLockSnap = await transaction.get(txLockRef);
      if (txLockSnap.exists()) {
        const existingAidId = txLockSnap.data().aid_id as string;
        const existingAidSnap = await transaction.get(doc(db, 'marriage_aids', existingAidId));
        if (existingAidSnap.exists()) {
          return { aid: toMarriageAid(existingAidSnap), alreadyProcessed: true };
        }
      }

      const memberSnap = await transaction.get(doc(db, 'members', input.memberId));
      if (!memberSnap.exists()) {
        throw new Error('العضو المستفيد غير موجود في قاعدة البيانات.');
      }
      const memberData = memberSnap.data();

      const counterRef = doc(db, 'counters', 'marriage_aids_seq');
      const counterSnap = await transaction.get(counterRef);
      const nextSeq = counterSnap.exists() ? Number(counterSnap.data().value ?? 0) + 1 : 1;
      const yearPart = input.requestDate.slice(0, 4) || todayIso.slice(0, 4);
      const requestNumber = `MA-${yearPart}-${String(nextSeq).padStart(4, '0')}`;

      const aidId = crypto.randomUUID();
      const aidRef = doc(db, 'marriage_aids', aidId);
      const isApproved = input.initialStage === 'معتمدة ولم تصرف';
      const resolvedApprovalDate = isApproved ? (input.approvalDate || todayIso) : undefined;
      const nowIso = new Date().toISOString();

      const docPayload = {
        request_number: requestNumber,
        member_id: input.memberId,
        member_name: memberData.name ?? '',
        national_id: String(memberData.national_id ?? ''),
        birth_date:
          typeof memberData.birth_date === 'string'
            ? memberData.birth_date
            : memberData.birth_date?.toDate?.()?.toISOString().split('T')[0] ?? '',
        group_id: memberData.group_id ?? '',
        group_name: memberData.group_name ?? '',
        eligibility_status: input.eligibilityStatus,
        eligibility_notes: (input.eligibilityNotes ?? '').trim(),
        eligibility_reviewed_by_uid: actorUid,
        eligibility_reviewed_by_name: actorName,
        eligibility_reviewed_at: nowIso,
        amount_halalas: approvedHalalas,
        disbursed_amount_halalas: 0,
        remaining_amount_halalas: approvedHalalas,
        due_date: input.requestDate,
        approval_date: resolvedApprovalDate ?? null,
        approved_by_uid: isApproved ? actorUid : null,
        approved_by_name: isApproved ? actorName : null,
        disbursement_date: '—',
        last_disbursement_date: null,
        status: input.initialStage,
        notes: (input.notes ?? '').trim() || 'مسجلة وفق لائحة معونة الزواج.',
        repeat_aid_acknowledged: Boolean(input.repeatAidAcknowledged),
        repeat_aid_justification: (input.repeatAidJustification ?? '').trim(),
        cash_transaction_id: null,
        created_by_uid: actorUid,
        created_by_name: actorName,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
        updated_by_uid: actorUid,
        updated_by_name: actorName,
        idempotency_key: safeKey,
      };

      transaction.set(aidRef, docPayload);
      transaction.set(counterRef, { value: nextSeq, updated_at: serverTimestamp() }, { merge: true });
      transaction.set(txLockRef, {
        type: 'marriage_aid_create',
        aid_id: aidId,
        request_number: requestNumber,
        idempotency_key: safeKey,
        performed_by_uid: actorUid,
        created_at: serverTimestamp(),
      });

      transaction.set(doc(db, 'audit_logs', crypto.randomUUID()), {
        action: 'marriage_aid_created',
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: activeActor?.role ?? 'مدير الصندوق',
        targetEntityType: 'marriage_aids',
        targetEntityId: aidId,
        details: {
          requestNumber,
          memberId: input.memberId,
          memberName: memberData.name ?? '',
          amount: fromHalalas(approvedHalalas),
          eligibilityStatus: input.eligibilityStatus,
          status: input.initialStage,
          approvalDate: resolvedApprovalDate ?? null,
          repeatAidAcknowledged: Boolean(input.repeatAidAcknowledged),
          repeatAidJustification: (input.repeatAidJustification ?? '').trim() || null,
        },
        timestamp: serverTimestamp(),
      });

      const createdAid: MarriageAid = {
        id: aidId,
        requestNumber,
        memberId: input.memberId,
        memberName: memberData.name ?? '',
        nationalId: String(memberData.national_id ?? ''),
        birthDate: docPayload.birth_date,
        groupId: docPayload.group_id,
        groupName: docPayload.group_name,
        eligibilityStatus: input.eligibilityStatus,
        eligibilityNotes: docPayload.eligibility_notes,
        eligibilityReviewedByUid: actorUid,
        eligibilityReviewedByName: actorName,
        eligibilityReviewedAt: nowIso,
        amount: fromHalalas(approvedHalalas),
        disbursedAmount: 0,
        remainingAmount: fromHalalas(approvedHalalas),
        dueDate: input.requestDate,
        approvalDate: resolvedApprovalDate,
        approvedByUid: isApproved ? actorUid : undefined,
        approvedByName: isApproved ? actorName : undefined,
        disbursementDate: '—',
        status: input.initialStage,
        notes: docPayload.notes,
        repeatAidAcknowledged: docPayload.repeat_aid_acknowledged,
        repeatAidJustification: docPayload.repeat_aid_justification || undefined,
        createdByUid: actorUid,
        createdByName: actorName,
        createdAt: nowIso,
        updatedAt: nowIso,
        updatedByUid: actorUid,
        updatedByName: actorName,
        idempotencyKey: safeKey,
      };

      return { aid: createdAid, alreadyProcessed: false };
    });
  },

  async reviewMarriageAidAtomic(params: {
    aidId: string;
    action: 'approve' | 'reject' | 'cancel' | 'edit';
    eligibilityStatus?: MarriageAidEligibilityStatus;
    eligibilityNotes?: string;
    amount?: number;
    requestDate?: string;
    notes?: string;
    reason?: string;
  }): Promise<MarriageAid> {
    enforceServiceAuth('marriage_aid:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('إدارة معونة الزواج متاحة لمدير الصندوق فقط.');
    }

    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name ?? 'مدير الصندوق';
    const todayIso = getTodayIsoDate();
    const nowIso = new Date().toISOString();

    return await runTransaction(db, async (transaction) => {
      const aidRef = doc(db, 'marriage_aids', params.aidId);
      const aidSnap = await transaction.get(aidRef);
      if (!aidSnap.exists()) {
        throw new Error('سجل معونة الزواج غير موجود.');
      }

      const currentAid = toMarriageAid(aidSnap);
      const currentComputed = computeMarriageAidAmounts(currentAid);
      let updateFields: Record<string, any> = {};
      let auditAction = 'marriage_aid_updated';
      let auditDetails: Record<string, any> = {
        requestNumber: currentAid.requestNumber ?? null,
        memberId: currentAid.memberId,
        memberName: currentAid.memberName,
        previousStatus: currentComputed.canonicalStatus,
      };

      if (params.action === 'approve') {
        const res = validateApproveMarriageAid(currentAid, params.eligibilityStatus);
        if (!res.ok) throw new Error(res.error);
        updateFields = {
          eligibility_status: res.data.nextEligibility,
          ...(params.eligibilityNotes !== undefined ? { eligibility_notes: params.eligibilityNotes.trim() } : {}),
          eligibility_reviewed_by_uid: actorUid,
          eligibility_reviewed_by_name: actorName,
          eligibility_reviewed_at: nowIso,
          status: res.data.nextStatus,
          approval_date: todayIso,
          approved_by_uid: actorUid,
          approved_by_name: actorName,
          ...(params.notes !== undefined ? { notes: params.notes.trim() || currentAid.notes } : {}),
          updated_at: serverTimestamp(),
          updated_by_uid: actorUid,
          updated_by_name: actorName,
        };
        auditAction = 'marriage_aid_approved';
        auditDetails = {
          ...auditDetails,
          nextStatus: res.data.nextStatus,
          approvedAmount: currentComputed.approvedAmount,
        };
      } else if (params.action === 'reject') {
        const res = validateRejectMarriageAid(currentAid, params.reason ?? '');
        if (!res.ok) throw new Error(res.error);
        updateFields = {
          status: 'مرفوضة',
          remaining_amount_halalas: 0,
          rejection_reason: res.data.reason,
          rejected_at: nowIso,
          rejected_by_uid: actorUid,
          rejected_by_name: actorName,
          ...(params.eligibilityStatus ? { eligibility_status: params.eligibilityStatus } : {}),
          updated_at: serverTimestamp(),
          updated_by_uid: actorUid,
          updated_by_name: actorName,
        };
        auditAction = 'marriage_aid_rejected';
        auditDetails = {
          ...auditDetails,
          nextStatus: 'مرفوضة',
          reason: res.data.reason,
        };
      } else if (params.action === 'cancel') {
        const res = validateCancelMarriageAid(currentAid, params.reason ?? '');
        if (!res.ok) throw new Error(res.error);
        updateFields = {
          status: 'ملغاة',
          remaining_amount_halalas: 0,
          cancellation_reason: res.data.reason,
          cancelled_at: nowIso,
          cancelled_by_uid: actorUid,
          cancelled_by_name: actorName,
          updated_at: serverTimestamp(),
          updated_by_uid: actorUid,
          updated_by_name: actorName,
        };
        auditAction = 'marriage_aid_cancelled';
        auditDetails = {
          ...auditDetails,
          nextStatus: 'ملغاة',
          reason: res.data.reason,
        };
      } else {
        const res = validateEditMarriageAid(currentAid, {
          amount: params.amount ?? currentAid.amount,
          requestDate: params.requestDate ?? currentAid.dueDate,
          eligibilityStatus: params.eligibilityStatus ?? currentComputed.eligibilityStatus,
          eligibilityNotes: params.eligibilityNotes ?? currentAid.eligibilityNotes,
          notes: params.notes ?? currentAid.notes,
        });
        if (!res.ok) throw new Error(res.error);
        updateFields = {
          amount_halalas: res.data.approvedHalalas,
          disbursed_amount_halalas: currentComputed.disbursedHalalas,
          remaining_amount_halalas: res.data.remainingHalalas,
          due_date: res.data.requestDate,
          eligibility_status: res.data.eligibilityStatus,
          eligibility_notes: res.data.eligibilityNotes,
          eligibility_reviewed_by_uid: actorUid,
          eligibility_reviewed_by_name: actorName,
          eligibility_reviewed_at: nowIso,
          notes: res.data.notes,
          status: res.data.nextStatus,
          updated_at: serverTimestamp(),
          updated_by_uid: actorUid,
          updated_by_name: actorName,
        };
        auditAction = 'marriage_aid_edited';
        auditDetails = {
          ...auditDetails,
          nextStatus: res.data.nextStatus,
          previousAmount: currentComputed.approvedAmount,
          nextAmount: res.data.approvedAmount,
          eligibilityStatus: res.data.eligibilityStatus,
        };
      }

      transaction.update(aidRef, updateFields);
      transaction.set(doc(db, 'audit_logs', crypto.randomUUID()), {
        action: auditAction,
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: activeActor?.role ?? 'مدير الصندوق',
        targetEntityType: 'marriage_aids',
        targetEntityId: params.aidId,
        details: auditDetails,
        timestamp: serverTimestamp(),
      });

      const merged: MarriageAid = {
        ...currentAid,
        eligibilityStatus: updateFields.eligibility_status ?? currentAid.eligibilityStatus,
        eligibilityNotes: updateFields.eligibility_notes ?? currentAid.eligibilityNotes,
        eligibilityReviewedByUid: updateFields.eligibility_reviewed_by_uid ?? currentAid.eligibilityReviewedByUid,
        eligibilityReviewedByName: updateFields.eligibility_reviewed_by_name ?? currentAid.eligibilityReviewedByName,
        eligibilityReviewedAt: updateFields.eligibility_reviewed_at ?? currentAid.eligibilityReviewedAt,
        amount:
          updateFields.amount_halalas !== undefined
            ? fromHalalas(updateFields.amount_halalas)
            : currentAid.amount,
        disbursedAmount:
          updateFields.disbursed_amount_halalas !== undefined
            ? fromHalalas(updateFields.disbursed_amount_halalas)
            : currentComputed.disbursedAmount,
        remainingAmount:
          updateFields.remaining_amount_halalas !== undefined
            ? fromHalalas(updateFields.remaining_amount_halalas)
            : currentComputed.remainingAmount,
        dueDate: updateFields.due_date ?? currentAid.dueDate,
        approvalDate: updateFields.approval_date ?? currentAid.approvalDate,
        approvedByUid: updateFields.approved_by_uid ?? currentAid.approvedByUid,
        approvedByName: updateFields.approved_by_name ?? currentAid.approvedByName,
        rejectionReason: updateFields.rejection_reason ?? currentAid.rejectionReason,
        rejectedAt: updateFields.rejected_at ?? currentAid.rejectedAt,
        rejectedByUid: updateFields.rejected_by_uid ?? currentAid.rejectedByUid,
        rejectedByName: updateFields.rejected_by_name ?? currentAid.rejectedByName,
        cancellationReason: updateFields.cancellation_reason ?? currentAid.cancellationReason,
        cancelledAt: updateFields.cancelled_at ?? currentAid.cancelledAt,
        cancelledByUid: updateFields.cancelled_by_uid ?? currentAid.cancelledByUid,
        cancelledByName: updateFields.cancelled_by_name ?? currentAid.cancelledByName,
        notes: updateFields.notes ?? currentAid.notes,
        status: updateFields.status ?? currentAid.status,
        updatedAt: nowIso,
        updatedByUid: actorUid,
        updatedByName: actorName,
      };
      return merged;
    });
  },

  async disburseMarriageAidAtomic(params: {
    aidId: string;
    amount: number;
    disbursementDate: string;
    paymentMethod: PaymentMethod;
    referenceNumber?: string;
    notes?: string;
    idempotencyKey?: string;
  }): Promise<{
    aid: MarriageAid;
    disbursement: MarriageAidDisbursement;
    cashTransaction: CashTransaction;
    alreadyProcessed: boolean;
  }> {
    enforceServiceAuth('marriage_aid:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('صرف معونة الزواج متاح لمدير الصندوق فقط.');
    }

    const rawKey = params.idempotencyKey || `ma_disb_${params.aidId}_${crypto.randomUUID()}`;
    const safeKey = String(rawKey).replace(/[^a-zA-Z0-9_\-:.]/g, '_');
    const cashIdempKey = `cash_${safeKey}`;
    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name ?? 'مدير الصندوق';
    const nowIso = new Date().toISOString();

    const [livePayments, liveExpenses, liveCashTxs, liveAids, liveAllDisbursements] = await Promise.all([
      this.listPayments({}),
      this.listExpenses({}),
      this.listCashTransactions(),
      this.listMarriageAids(),
      this.listMarriageAidDisbursements(),
    ]);
    const liveAidDisbursements = liveAllDisbursements.filter((d) => d.aidId === params.aidId);
    const fundLiquidity = computeFundLiquidityHalalas(livePayments, liveExpenses, liveCashTxs, {
      marriageAids: liveAids,
      marriageAidDisbursements: liveAllDisbursements,
    });

    return await runTransaction(db, async (transaction) => {
      const txLockRef = doc(db, 'marriage_aid_transactions', safeKey);
      const cashLockRef = doc(db, 'financial_transactions', cashIdempKey);
      const [txLockSnap, cashLockSnap, aidSnap, counterSnap] = await Promise.all([
        transaction.get(txLockRef),
        transaction.get(cashLockRef),
        transaction.get(doc(db, 'marriage_aids', params.aidId)),
        transaction.get(doc(db, 'counters', 'marriage_aid_vouchers')),
      ]);

      if (!aidSnap.exists()) {
        throw new Error('سجل معونة الزواج غير موجود.');
      }

      if (txLockSnap.exists() || cashLockSnap.exists()) {
        const existingDisbId = txLockSnap.data()?.disbursement_id as string | undefined;
        if (existingDisbId) {
          const existingDisbSnap = await transaction.get(doc(db, 'marriage_aid_disbursements', existingDisbId));
          const existingAid = toMarriageAid(aidSnap);
          if (existingDisbSnap.exists()) {
            const disb = toMarriageAidDisbursement(existingDisbSnap);
            const cashSnap = disb.cashTransactionId
              ? await transaction.get(doc(db, 'cash_transactions', disb.cashTransactionId))
              : null;
            return {
              aid: existingAid,
              disbursement: disb,
              cashTransaction: cashSnap?.exists()
                ? toCashTransaction(cashSnap)
                : {
                    id: disb.cashTransactionId || crypto.randomUUID(),
                    direction: 'expense',
                    category: 'marriage_aid',
                    amount: disb.amount,
                    amountHalalas: disb.amountHalalas,
                    date: disb.disbursementDate,
                    year: Number(disb.disbursementDate.slice(0, 4)),
                    memberId: disb.memberId,
                    memberName: disb.memberNameSnapshot,
                    sourceType: 'marriage_aid',
                    sourceId: disb.id,
                    idempotencyKey: cashIdempKey,
                    createdAt: nowIso,
                  },
              alreadyProcessed: true,
            };
          }
        }
        throw new Error('تم تسجيل سند الصرف هذا مسبقاً (منع التكرار).');
      }

      const currentAid = toMarriageAid(aidSnap);
      const memberSnap = await transaction.get(doc(db, 'members', currentAid.memberId));
      const memberData = memberSnap.exists() ? memberSnap.data() : null;

      const plan = planMarriageAidDisbursement(
        currentAid,
        {
          amount: params.amount,
          disbursementDate: params.disbursementDate,
          paymentMethod: params.paymentMethod,
          referenceNumber: params.referenceNumber,
          notes: params.notes,
        },
        liveAidDisbursements,
        fundLiquidity.netBalanceHalalas
      );
      if (!plan.ok) {
        throw new Error(plan.error);
      }

      const nextSeq = counterSnap.exists() ? Number(counterSnap.data().value ?? 0) + 1 : 1;
      const yearNum = Number(plan.data.disbursementDate.slice(0, 4));
      const voucherNumber = `MAD-${yearNum}-${String(nextSeq).padStart(5, '0')}`;

      const disbursementId = crypto.randomUUID();
      const cashTxId = crypto.randomUUID();
      const memberName = memberData?.name ?? currentAid.memberName;
      const nationalId = String(memberData?.national_id ?? currentAid.nationalId ?? '');
      const groupId = memberData?.group_id ?? currentAid.groupId ?? '';
      const groupName = memberData?.group_name ?? currentAid.groupName ?? '';

      const disbPayload = {
        voucher_number: voucherNumber,
        aid_id: currentAid.id,
        request_number: currentAid.requestNumber ?? null,
        member_id: currentAid.memberId,
        member_name_snapshot: memberName,
        national_id_snapshot: nationalId,
        group_id_snapshot: groupId,
        group_name_snapshot: groupName,
        amount_halalas: plan.data.disbursementHalalas,
        disbursement_date: plan.data.disbursementDate,
        payment_method: plan.data.paymentMethod,
        reference_number: plan.data.referenceNumber,
        notes: plan.data.notes || `صرف معونة زواج (${currentAid.requestNumber ?? currentAid.id.slice(0, 8)})`,
        entry_type: 'disbursement',
        is_reversed: false,
        cash_transaction_id: cashTxId,
        idempotency_key: safeKey,
        recorded_by_uid: actorUid,
        recorded_by_name: actorName,
        created_at: serverTimestamp(),
      };

      const cashDescription = `صرف معونة زواج (${voucherNumber}): ${memberName}`;
      const cashPayload = {
        direction: 'expense',
        category: 'marriage_aid',
        amount_halalas: plan.data.disbursementHalalas,
        amountHalalas: plan.data.disbursementHalalas,
        date: plan.data.disbursementDate,
        year: yearNum,
        member_id: currentAid.memberId,
        member_name: memberName,
        group_id: groupId || null,
        group_name: groupName || null,
        source_type: 'marriage_aid',
        source_id: disbursementId,
        description: cashDescription,
        notes: plan.data.notes || '',
        recorded_by: actorName,
        idempotency_key: cashIdempKey,
        created_at: serverTimestamp(),
      };

      transaction.set(doc(db, 'marriage_aid_disbursements', disbursementId), disbPayload);
      transaction.set(doc(db, 'cash_transactions', cashTxId), cashPayload);
      transaction.update(aidSnap.ref, {
        member_name: memberName,
        national_id: nationalId,
        group_id: groupId,
        group_name: groupName,
        disbursed_amount_halalas: plan.data.nextDisbursedHalalas,
        remaining_amount_halalas: plan.data.nextRemainingHalalas,
        status: plan.data.nextStatus,
        disbursement_date: plan.data.disbursementDate,
        last_disbursement_date: plan.data.disbursementDate,
        cash_transaction_id: cashTxId,
        updated_at: serverTimestamp(),
        updated_by_uid: actorUid,
        updated_by_name: actorName,
      });

      transaction.set(doc(db, 'counters', 'marriage_aid_vouchers'), {
        value: nextSeq,
        updated_at: serverTimestamp(),
      }, { merge: true });
      transaction.set(txLockRef, {
        type: 'marriage_aid_disbursement',
        aid_id: currentAid.id,
        disbursement_id: disbursementId,
        voucher_number: voucherNumber,
        idempotency_key: safeKey,
        performed_by_uid: actorUid,
        created_at: serverTimestamp(),
      });
      transaction.set(cashLockRef, {
        idempotency_key: cashIdempKey,
        type: 'marriage_aid_cash_disbursement',
        reference_id: cashTxId,
        created_at: serverTimestamp(),
      });
      transaction.set(doc(db, 'audit_logs', crypto.randomUUID()), {
        action: 'marriage_aid_disbursed',
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: activeActor?.role ?? 'مدير الصندوق',
        targetEntityType: 'marriage_aids',
        targetEntityId: currentAid.id,
        details: {
          requestNumber: currentAid.requestNumber ?? null,
          disbursementId,
          voucherNumber,
          cashTransactionId: cashTxId,
          memberId: currentAid.memberId,
          memberName,
          disbursedAmount: plan.data.disbursementAmount,
          totalDisbursedAfter: plan.data.nextDisbursedAmount,
          remainingAfter: plan.data.nextRemainingAmount,
          statusAfter: plan.data.nextStatus,
          paymentMethod: plan.data.paymentMethod,
          disbursementDate: plan.data.disbursementDate,
        },
        timestamp: serverTimestamp(),
      });

      const updatedAid: MarriageAid = {
        ...currentAid,
        memberName,
        nationalId,
        groupId,
        groupName,
        disbursedAmount: plan.data.nextDisbursedAmount,
        remainingAmount: plan.data.nextRemainingAmount,
        status: plan.data.nextStatus,
        disbursementDate: plan.data.disbursementDate,
        lastDisbursementDate: plan.data.disbursementDate,
        cashTransactionId: cashTxId,
        updatedAt: nowIso,
        updatedByUid: actorUid,
        updatedByName: actorName,
      };
      const disbursement: MarriageAidDisbursement = {
        id: disbursementId,
        voucherNumber,
        aidId: currentAid.id,
        requestNumber: currentAid.requestNumber,
        memberId: currentAid.memberId,
        memberNameSnapshot: memberName,
        nationalIdSnapshot: nationalId,
        groupIdSnapshot: groupId,
        groupNameSnapshot: groupName,
        amount: plan.data.disbursementAmount,
        amountHalalas: plan.data.disbursementHalalas,
        disbursementDate: plan.data.disbursementDate,
        paymentMethod: plan.data.paymentMethod,
        referenceNumber: plan.data.referenceNumber || undefined,
        notes: disbPayload.notes,
        entryType: 'disbursement',
        isReversed: false,
        cashTransactionId: cashTxId,
        idempotencyKey: safeKey,
        recordedByUid: actorUid,
        recordedByName: actorName,
        createdAt: nowIso,
      };
      const cashTransaction: CashTransaction = {
        id: cashTxId,
        direction: 'expense',
        category: 'marriage_aid',
        amount: plan.data.disbursementAmount,
        amountHalalas: plan.data.disbursementHalalas,
        date: plan.data.disbursementDate,
        year: yearNum,
        memberId: currentAid.memberId,
        memberName,
        groupId: groupId || undefined,
        groupName: groupName || undefined,
        sourceType: 'marriage_aid',
        sourceId: disbursementId,
        description: cashDescription,
        notes: plan.data.notes || '',
        recordedBy: actorName,
        idempotencyKey: cashIdempKey,
        createdAt: nowIso,
      };

      return { aid: updatedAid, disbursement, cashTransaction, alreadyProcessed: false };
    });
  },

  async reverseMarriageAidDisbursementAtomic(params: {
    aidId: string;
    disbursementId: string;
    reason: string;
    idempotencyKey?: string;
  }): Promise<{
    aid: MarriageAid;
    reversalDisbursement: MarriageAidDisbursement;
    cashTransaction: CashTransaction;
  }> {
    enforceServiceAuth('marriage_aid:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('عكس صرف معونة الزواج متاح لمدير الصندوق فقط.');
    }

    const rawKey = params.idempotencyKey || `ma_rev_${params.disbursementId}_${crypto.randomUUID()}`;
    const safeKey = String(rawKey).replace(/[^a-zA-Z0-9_\-:.]/g, '_');
    const cashRevIdempKey = `cash_${safeKey}`;
    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name ?? 'مدير الصندوق';
    const reversalDate = getTodayIsoDate();
    const nowIso = new Date().toISOString();

    const preExistingDisbursements = await this.listMarriageAidDisbursements(params.aidId);

    return await runTransaction(db, async (transaction) => {
      const txLockRef = doc(db, 'marriage_aid_transactions', safeKey);
      const cashLockRef = doc(db, 'financial_transactions', cashRevIdempKey);
      const aidRef = doc(db, 'marriage_aids', params.aidId);
      const origDisbRef = doc(db, 'marriage_aid_disbursements', params.disbursementId);
      const counterRef = doc(db, 'counters', 'marriage_aid_vouchers');

      const [txLockSnap, cashLockSnap, aidSnap, origDisbSnap, counterSnap] = await Promise.all([
        transaction.get(txLockRef),
        transaction.get(cashLockRef),
        transaction.get(aidRef),
        transaction.get(origDisbRef),
        transaction.get(counterRef),
      ]);

      if (txLockSnap.exists() || cashLockSnap.exists()) {
        throw new Error('تم تنفيذ عكس سند الصرف هذا مسبقاً.');
      }
      if (!aidSnap.exists()) {
        throw new Error('سجل معونة الزواج غير موجود.');
      }
      if (!origDisbSnap.exists()) {
        throw new Error('سند الصرف المحدد غير موجود.');
      }

      const currentAid = toMarriageAid(aidSnap);
      const origDisb = toMarriageAidDisbursement(origDisbSnap);
      const plan = planMarriageAidDisbursementReversal(
        currentAid,
        origDisb,
        params.reason,
        preExistingDisbursements
      );
      if (!plan.ok) {
        throw new Error(plan.error);
      }

      const nextSeq = counterSnap.exists() ? Number(counterSnap.data().value ?? 0) + 1 : 1;
      const yearNum = Number(reversalDate.slice(0, 4));
      const reversalVoucherNumber = `MAD-REV-${yearNum}-${String(nextSeq).padStart(5, '0')}`;
      const reversalId = crypto.randomUUID();
      const revCashId = crypto.randomUUID();

      transaction.update(origDisbRef, {
        is_reversed: true,
        reversed_at: nowIso,
        reversed_by_uid: actorUid,
        reversed_by_name: actorName,
        reversal_reason: plan.data.reason,
        reversal_disbursement_id: reversalId,
      });

      const reversalPayload = {
        voucher_number: reversalVoucherNumber,
        aid_id: currentAid.id,
        request_number: currentAid.requestNumber ?? null,
        member_id: currentAid.memberId,
        member_name_snapshot: origDisb.memberNameSnapshot || currentAid.memberName,
        national_id_snapshot: origDisb.nationalIdSnapshot ?? currentAid.nationalId,
        group_id_snapshot: origDisb.groupIdSnapshot ?? currentAid.groupId ?? '',
        group_name_snapshot: origDisb.groupNameSnapshot ?? currentAid.groupName ?? '',
        amount_halalas: plan.data.reversedAmountHalalas,
        disbursement_date: reversalDate,
        payment_method: origDisb.paymentMethod,
        reference_number: origDisb.voucherNumber,
        notes: `عكس سند الصرف ${origDisb.voucherNumber}: ${plan.data.reason}`,
        entry_type: 'reversal',
        is_reversed: false,
        reversed_disbursement_id: origDisb.id,
        reversal_reason: plan.data.reason,
        cash_transaction_id: revCashId,
        idempotency_key: safeKey,
        recorded_by_uid: actorUid,
        recorded_by_name: actorName,
        created_at: serverTimestamp(),
      };

      const cashDesc = `عكس صرف معونة زواج (${origDisb.voucherNumber}): ${currentAid.memberName} — ${plan.data.reason}`;
      const revCashPayload = {
        direction: 'income',
        category: 'marriage_aid',
        amount_halalas: plan.data.reversedAmountHalalas,
        amountHalalas: plan.data.reversedAmountHalalas,
        date: reversalDate,
        year: yearNum,
        member_id: currentAid.memberId,
        member_name: currentAid.memberName,
        group_id: currentAid.groupId ?? null,
        group_name: currentAid.groupName ?? null,
        source_type: 'marriage_aid',
        source_id: reversalId,
        description: cashDesc,
        notes: plan.data.reason,
        recorded_by: actorName,
        idempotency_key: cashRevIdempKey,
        created_at: serverTimestamp(),
      };

      transaction.set(doc(db, 'marriage_aid_disbursements', reversalId), reversalPayload);
      transaction.set(doc(db, 'cash_transactions', revCashId), revCashPayload);
      transaction.update(aidRef, {
        disbursed_amount_halalas: plan.data.nextDisbursedHalalas,
        remaining_amount_halalas: plan.data.nextRemainingHalalas,
        status: plan.data.nextStatus,
        disbursement_date: plan.data.nextLastDisbursementDate,
        last_disbursement_date:
          plan.data.nextLastDisbursementDate === '—' ? null : plan.data.nextLastDisbursementDate,
        updated_at: serverTimestamp(),
        updated_by_uid: actorUid,
        updated_by_name: actorName,
      });
      transaction.set(counterRef, { value: nextSeq, updated_at: serverTimestamp() }, { merge: true });
      transaction.set(txLockRef, {
        type: 'marriage_aid_reversal',
        aid_id: currentAid.id,
        disbursement_id: reversalId,
        reversed_disbursement_id: origDisb.id,
        idempotency_key: safeKey,
        performed_by_uid: actorUid,
        created_at: serverTimestamp(),
      });
      transaction.set(cashLockRef, {
        idempotency_key: cashRevIdempKey,
        type: 'marriage_aid_cash_reversal',
        reference_id: revCashId,
        created_at: serverTimestamp(),
      });
      transaction.set(doc(db, 'audit_logs', crypto.randomUUID()), {
        action: 'marriage_aid_disbursement_reversed',
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: activeActor?.role ?? 'مدير الصندوق',
        targetEntityType: 'marriage_aids',
        targetEntityId: currentAid.id,
        details: {
          originalDisbursementId: origDisb.id,
          originalVoucherNumber: origDisb.voucherNumber,
          reversalDisbursementId: reversalId,
          reversalVoucherNumber,
          cashTransactionId: revCashId,
          reversedAmount: origDisb.amount,
          reason: plan.data.reason,
          statusAfter: plan.data.nextStatus,
          remainingAfter: plan.data.nextRemainingAmount,
        },
        timestamp: serverTimestamp(),
      });

      const updatedAid: MarriageAid = {
        ...currentAid,
        disbursedAmount: plan.data.nextDisbursedAmount,
        remainingAmount: plan.data.nextRemainingAmount,
        status: plan.data.nextStatus,
        disbursementDate: plan.data.nextLastDisbursementDate,
        lastDisbursementDate:
          plan.data.nextLastDisbursementDate === '—'
            ? undefined
            : plan.data.nextLastDisbursementDate,
        updatedAt: nowIso,
        updatedByUid: actorUid,
        updatedByName: actorName,
      };
      const reversalDisbursement: MarriageAidDisbursement = {
        id: reversalId,
        voucherNumber: reversalVoucherNumber,
        aidId: currentAid.id,
        requestNumber: currentAid.requestNumber,
        memberId: currentAid.memberId,
        memberNameSnapshot: reversalPayload.member_name_snapshot,
        nationalIdSnapshot: reversalPayload.national_id_snapshot,
        groupIdSnapshot: reversalPayload.group_id_snapshot,
        groupNameSnapshot: reversalPayload.group_name_snapshot,
        amount: origDisb.amount,
        amountHalalas: plan.data.reversedAmountHalalas,
        disbursementDate: reversalDate,
        paymentMethod: origDisb.paymentMethod,
        referenceNumber: origDisb.voucherNumber,
        notes: reversalPayload.notes,
        entryType: 'reversal',
        isReversed: false,
        reversedDisbursementId: origDisb.id,
        reversalReason: plan.data.reason,
        cashTransactionId: revCashId,
        idempotencyKey: safeKey,
        recordedByUid: actorUid,
        recordedByName: actorName,
        createdAt: nowIso,
      };
      const cashTransaction: CashTransaction = {
        id: revCashId,
        direction: 'income',
        category: 'marriage_aid',
        amount: origDisb.amount,
        amountHalalas: plan.data.reversedAmountHalalas,
        date: reversalDate,
        year: yearNum,
        memberId: currentAid.memberId,
        memberName: currentAid.memberName,
        groupId: currentAid.groupId,
        groupName: currentAid.groupName,
        sourceType: 'marriage_aid',
        sourceId: reversalId,
        description: cashDesc,
        notes: plan.data.reason,
        recordedBy: actorName,
        idempotencyKey: cashRevIdempKey,
        createdAt: nowIso,
      };

      return { aid: updatedAid, reversalDisbursement, cashTransaction };
    });
  },

  async disburseMarriageAid(aidId: string, disbursementDate: string): Promise<void> {
    enforceServiceAuth('marriage_aid:write');
    const aidSnap = await getDoc(doc(db, 'marriage_aids', aidId));
    if (!aidSnap.exists()) throw new Error('سجل معونة الزواج غير موجود.');
    const aid = toMarriageAid(aidSnap);
    const computed = computeMarriageAidAmounts(aid);
    await this.disburseMarriageAidAtomic({
      aidId,
      amount: computed.remainingAmount,
      disbursementDate,
      paymentMethod: 'تحويل بنكي',
    });
  },

  async reverseMarriageAidDisbursement(aidId: string): Promise<void> {
    enforceServiceAuth('marriage_aid:write');
    const disbs = await this.listMarriageAidDisbursements(aidId);
    const active = disbs.find((d) => d.entryType === 'disbursement' && !d.isReversed);
    if (!active) {
      throw new Error('لا يوجد سند صرف نشط لعكسه لهذه المعونة.');
    }
    await this.reverseMarriageAidDisbursementAtomic({
      aidId,
      disbursementId: active.id,
      reason: 'عكس سند صرف معونة زواج',
    });
  },

  async getMarriageAidById(id: string): Promise<MarriageAid | null> {
    enforceServiceAuth('marriage_aid:read');
    const snap = await getDoc(doc(db, 'marriage_aids', id));
    if (!snap.exists()) return null;
    return toMarriageAid(snap);
  },

  async createExpense(data: {
    year: number;
    title: string;
    reason: string;
    category: string;
    amount: number;
    date: string;
    notes: string;
    recordedBy: string;
    idempotencyKey?: string;
  }): Promise<Expense> {
    const res = await this.createExpenseAtomic(data);
    return res.expense;
  },

  async updateExpense(id: string, data: Partial<Expense>): Promise<void> {
    enforceServiceAuth('expense:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('تعديل المصروفات متاح لمدير الصندوق فقط.');
    }
    const snap = await getDoc(doc(db, 'expenses', id));
    if (!snap.exists()) {
      throw new Error('سجل المصروف غير موجود.');
    }
    const current = toExpense(snap);
    await this.updateExpenseAtomic({
      expenseId: id,
      title: data.title ?? current.title,
      reason: data.reason ?? current.reason,
      category: (data.category ?? current.category) as Expense['category'],
      amount: data.amount ?? current.amount,
      date: data.date ?? current.date,
      year: data.year ?? current.year,
      notes: data.notes ?? current.notes,
      editReason: data.lastEditReason || 'تعديل بيانات المصروف',
    });
  },

  async reverseExpense(id: string, reason = 'عكس وإلغاء مصروف معتمد'): Promise<void> {
    await this.reverseExpenseAtomic({ expenseId: id, reason });
  },

  // ==================== ATOMIC EXPENSE & UNIFIED CASH LEDGER OPERATIONS ====================

  async createExpenseAtomic(data: {
    year: number;
    title: string;
    reason: string;
    category: string;
    amount: number;
    date: string;
    notes: string;
    recordedBy?: string;
    idempotencyKey?: string;
    minSeq?: number;
  }): Promise<{ expense: Expense; cashTransaction: CashTransaction; alreadyProcessed: boolean }> {
    enforceServiceAuth('expense:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('تسجيل المصروفات متاح لمدير الصندوق فقط.');
    }

    const cleanTitle = data.title?.trim() ?? '';
    const cleanReason = data.reason?.trim() || cleanTitle;
    if (!cleanTitle) {
      throw new Error('يرجى إدخال اسم أو عنوان المصروف.');
    }
    const amountHalalas = toHalalas(data.amount);
    if (!Number.isFinite(data.amount) || amountHalalas <= 0) {
      throw new Error('يجب إدخال مبلغ مصروف صحيح أكبر من صفر.');
    }
    if (!isValidIsoDateString(data.date)) {
      throw new Error('يرجى إدخال تاريخ صرف صحيح.');
    }
    const yearNum = Number(data.year);
    if (!Number.isInteger(yearNum) || yearNum < 1300 || yearNum > 2200) {
      throw new Error('السنة المالية غير صالحة.');
    }

    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name || data.recordedBy || 'مدير الصندوق';
    const rawKey = data.idempotencyKey || `exp_create_${crypto.randomUUID()}`;
    const safeKey = String(rawKey).replace(/[^a-zA-Z0-9_\-:.]/g, '_');
    const cashIdempKey = `cash_${safeKey}`;
    const nowIso = new Date().toISOString();

    const [livePayments, liveExpenses, liveCashTxs, liveAids, liveAidDisb] = await Promise.all([
      this.listPayments({}),
      this.listExpenses({}),
      this.listCashTransactions(),
      this.listMarriageAids(),
      this.listMarriageAidDisbursements(),
    ]);
    const currentLiquidity = computeUnifiedFundBalance({
      payments: livePayments,
      expenses: liveExpenses,
      cashTransactions: liveCashTxs,
      marriageAids: liveAids,
      marriageAidDisbursements: liveAidDisb,
    });
    const balanceBeforeHalalas = currentLiquidity.currentBalanceHalalas;
    const balanceAfterHalalas = balanceBeforeHalalas - amountHalalas;

    return await runTransaction(db, async (transaction) => {
      const expLockRef = doc(db, 'financial_transactions', safeKey);
      const cashLockRef = doc(db, 'financial_transactions', cashIdempKey);
      const counterRef = doc(db, 'counters', 'expenses_seq');

      const [expLockSnap, cashLockSnap, counterSnap] = await Promise.all([
        transaction.get(expLockRef),
        transaction.get(cashLockRef),
        transaction.get(counterRef),
      ]);

      if (expLockSnap.exists() || cashLockSnap.exists()) {
        const existingExpId = expLockSnap.data()?.reference_id as string | undefined;
        if (existingExpId) {
          const existingExpSnap = await transaction.get(doc(db, 'expenses', existingExpId));
          if (existingExpSnap.exists()) {
            const existingExpense = toExpense(existingExpSnap);
            const existingCashSnap = existingExpense.cashTransactionId
              ? await transaction.get(doc(db, 'cash_transactions', existingExpense.cashTransactionId))
              : null;
            return {
              expense: existingExpense,
              cashTransaction: existingCashSnap?.exists()
                ? toCashTransaction(existingCashSnap)
                : {
                    id: existingExpense.cashTransactionId || crypto.randomUUID(),
                    direction: 'expense',
                    category: 'general_expense',
                    amount: existingExpense.amount,
                    amountHalalas: toHalalas(existingExpense.amount),
                    date: existingExpense.date,
                    year: existingExpense.year,
                    sourceType: 'general_expense',
                    sourceId: existingExpense.id,
                    sourceRef: existingExpense.operationNumber,
                    entryType: 'entry',
                    status: 'معتمدة',
                    description: `مصروف: ${existingExpense.title} - ${existingExpense.reason}`,
                    recordedBy: existingExpense.recordedBy,
                    idempotencyKey: cashIdempKey,
                    createdAt: nowIso,
                  },
              alreadyProcessed: true,
            };
          }
        }
        throw new Error('تم تسجيل هذا المصروف مسبقاً (منع التكرار).');
      }

      const counterVal = counterSnap.exists() ? Number(counterSnap.data().value ?? 0) : 0;
      const nextSeq = Math.max(counterVal + 1, data.minSeq ?? 1);
      const operationNumber = `EXP-${yearNum}-${String(nextSeq).padStart(4, '0')}`;

      const expenseId = crypto.randomUUID();
      const cashTxId = crypto.randomUUID();
      const cleanNotes = (data.notes ?? '').trim() || 'تم الصرف بموجب سند معتمد.';
      const cashDescription = `مصروف (${operationNumber}): ${cleanTitle} - ${cleanReason}`;

      transaction.set(doc(db, 'expenses', expenseId), {
        operation_number: operationNumber,
        year: yearNum,
        title: cleanTitle,
        reason: cleanReason,
        category: data.category,
        amount_halalas: amountHalalas,
        balance_before_halalas: balanceBeforeHalalas,
        balance_after_halalas: balanceAfterHalalas,
        date: data.date,
        recorded_by: actorName,
        recorded_by_uid: actorUid,
        notes: cleanNotes,
        cash_transaction_id: cashTxId,
        idempotency_key: safeKey,
        status: 'نشط',
        is_reversed: false,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
      });

      transaction.set(doc(db, 'cash_transactions', cashTxId), {
        direction: 'expense',
        category: 'general_expense',
        amount_halalas: amountHalalas,
        amountHalalas,
        date: data.date,
        year: yearNum,
        member_id: null,
        member_name: null,
        group_id: null,
        group_name: null,
        source_type: 'general_expense',
        source_id: expenseId,
        source_ref: operationNumber,
        entry_type: 'entry',
        status: 'معتمدة',
        description: cashDescription,
        notes: cleanNotes,
        recorded_by: actorName,
        recorded_by_uid: actorUid,
        idempotency_key: cashIdempKey,
        created_at: serverTimestamp(),
      });

      transaction.set(counterRef, { value: nextSeq, updated_at: serverTimestamp() }, { merge: true });
      transaction.set(expLockRef, {
        type: 'expense_create',
        reference_id: expenseId,
        operation_number: operationNumber,
        idempotency_key: safeKey,
        performed_by_uid: actorUid,
        created_at: serverTimestamp(),
      });
      transaction.set(cashLockRef, {
        type: 'cash_transaction',
        reference_id: cashTxId,
        source_id: expenseId,
        idempotency_key: cashIdempKey,
        performed_by_uid: actorUid,
        created_at: serverTimestamp(),
      });
      transaction.set(doc(db, 'audit_logs', crypto.randomUUID()), {
        action: 'expense_created',
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: activeActor?.role ?? 'مدير الصندوق',
        targetEntityType: 'expenses',
        targetEntityId: expenseId,
        details: {
          operationNumber,
          title: cleanTitle,
          reason: cleanReason,
          category: data.category,
          amount: fromHalalas(amountHalalas),
          date: data.date,
          year: yearNum,
          cashTransactionId: cashTxId,
          balanceBefore: fromHalalas(balanceBeforeHalalas),
          balanceAfter: fromHalalas(balanceAfterHalalas),
        },
        timestamp: serverTimestamp(),
      });

      const expense: Expense = {
        id: expenseId,
        operationNumber,
        year: yearNum,
        title: cleanTitle,
        reason: cleanReason,
        category: data.category as Expense['category'],
        amount: fromHalalas(amountHalalas),
        balanceBefore: fromHalalas(balanceBeforeHalalas),
        balanceAfter: fromHalalas(balanceAfterHalalas),
        date: data.date,
        recordedBy: actorName,
        recordedByUid: actorUid,
        notes: cleanNotes,
        cashTransactionId: cashTxId,
        idempotencyKey: safeKey,
        status: 'نشط',
        isReversed: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const cashTransaction: CashTransaction = {
        id: cashTxId,
        direction: 'expense',
        category: 'general_expense',
        amount: fromHalalas(amountHalalas),
        amountHalalas,
        date: data.date,
        year: yearNum,
        sourceType: 'general_expense',
        sourceId: expenseId,
        sourceRef: operationNumber,
        entryType: 'entry',
        status: 'معتمدة',
        description: cashDescription,
        notes: cleanNotes,
        recordedBy: actorName,
        recordedByUid: actorUid,
        idempotencyKey: cashIdempKey,
        createdAt: nowIso,
      };

      return { expense, cashTransaction, alreadyProcessed: false };
    });
  },

  async updateExpenseAtomic(params: {
    expenseId: string;
    title: string;
    reason: string;
    category: Expense['category'];
    amount: number;
    date: string;
    year: number;
    notes: string;
    editReason: string;
  }): Promise<{ expense: Expense; adjustmentCashTransaction?: CashTransaction }> {
    enforceServiceAuth('expense:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('تعديل المصروفات متاح لمدير الصندوق فقط.');
    }
    const cleanEditReason = params.editReason?.trim() ?? '';
    if (cleanEditReason.length < 2) {
      throw new Error('يرجى توثيق سبب التعديل قبل حفظ التغييرات.');
    }
    const cleanTitle = params.title?.trim() ?? '';
    if (!cleanTitle) {
      throw new Error('يرجى إدخال عنوان المصروف.');
    }
    const newAmountH = toHalalas(params.amount);
    if (!Number.isFinite(params.amount) || newAmountH <= 0) {
      throw new Error('يجب إدخال مبلغ مصروف صحيح أكبر من صفر.');
    }
    if (!isValidIsoDateString(params.date)) {
      throw new Error('يرجى إدخال تاريخ صرف صحيح.');
    }

    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name ?? 'مدير الصندوق';
    const nowIso = new Date().toISOString();

    return await runTransaction(db, async (transaction) => {
      const expRef = doc(db, 'expenses', params.expenseId);
      const expSnap = await transaction.get(expRef);
      if (!expSnap.exists()) {
        throw new Error('سجل المصروف غير موجود.');
      }

      const existingExp = toExpense(expSnap);
      if (isExpenseReversed(existingExp)) {
        throw new Error('لا يمكن تعديل مصروف معكوس أو ملغى.');
      }

      const oldAmountH = toHalalas(existingExp.amount);
      const diffH = newAmountH - oldAmountH;
      const cleanReason = params.reason?.trim() || cleanTitle;
      const cleanNotes = params.notes?.trim() || existingExp.notes;

      transaction.update(expRef, {
        title: cleanTitle,
        reason: cleanReason,
        category: params.category,
        amount_halalas: newAmountH,
        date: params.date,
        year: Number(params.year),
        notes: cleanNotes,
        last_edit_reason: cleanEditReason,
        updated_at: serverTimestamp(),
        updated_by_uid: actorUid,
        updated_by_name: actorName,
      });

      let adjustmentCashTransaction: CashTransaction | undefined;
      if (diffH !== 0) {
        const adjCashId = crypto.randomUUID();
        const adjIdempKey = `cash_adj_${params.expenseId}_${Date.now()}_${adjCashId.slice(0, 6)}`;
        const direction: CashTransactionDirection = diffH > 0 ? 'expense' : 'income';
        const absDiffH = Math.abs(diffH);
        const adjDesc =
          diffH > 0
            ? `تسوية زيادة مصروف (${existingExp.operationNumber}): ${cleanTitle} — من ${existingExp.amount} إلى ${fromHalalas(newAmountH)} ر.س (${cleanEditReason})`
            : `تسوية تخفيض مصروف (${existingExp.operationNumber}): ${cleanTitle} — من ${existingExp.amount} إلى ${fromHalalas(newAmountH)} ر.س (${cleanEditReason})`;

        transaction.set(doc(db, 'cash_transactions', adjCashId), {
          direction,
          category: 'general_expense',
          amount_halalas: absDiffH,
          amountHalalas: absDiffH,
          date: params.date,
          year: Number(params.year),
          member_id: null,
          member_name: null,
          group_id: null,
          group_name: null,
          source_type: 'general_expense',
          source_id: existingExp.id,
          source_ref: existingExp.operationNumber,
          entry_type: 'adjustment',
          status: 'معتمدة',
          description: adjDesc,
          notes: cleanEditReason,
          recorded_by: actorName,
          recorded_by_uid: actorUid,
          idempotency_key: adjIdempKey,
          created_at: serverTimestamp(),
        });

        transaction.set(doc(db, 'financial_transactions', adjIdempKey), {
          type: 'expense_adjustment',
          reference_id: adjCashId,
          source_id: existingExp.id,
          idempotency_key: adjIdempKey,
          performed_by_uid: actorUid,
          created_at: serverTimestamp(),
        });

        adjustmentCashTransaction = {
          id: adjCashId,
          direction,
          category: 'general_expense',
          amount: fromHalalas(absDiffH),
          amountHalalas: absDiffH,
          date: params.date,
          year: Number(params.year),
          sourceType: 'general_expense',
          sourceId: existingExp.id,
          sourceRef: existingExp.operationNumber,
          entryType: 'adjustment',
          status: 'معتمدة',
          description: adjDesc,
          notes: cleanEditReason,
          recordedBy: actorName,
          recordedByUid: actorUid,
          idempotencyKey: adjIdempKey,
          createdAt: nowIso,
        };
      }

      transaction.set(doc(db, 'audit_logs', crypto.randomUUID()), {
        action: 'expense_updated',
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: activeActor?.role ?? 'مدير الصندوق',
        targetEntityType: 'expenses',
        targetEntityId: existingExp.id,
        details: {
          operationNumber: existingExp.operationNumber,
          editReason: cleanEditReason,
          previous: {
            title: existingExp.title,
            reason: existingExp.reason,
            category: existingExp.category,
            amount: existingExp.amount,
            date: existingExp.date,
            year: existingExp.year,
          },
          next: {
            title: cleanTitle,
            reason: cleanReason,
            category: params.category,
            amount: fromHalalas(newAmountH),
            date: params.date,
            year: Number(params.year),
          },
          adjustmentCashTransactionId: adjustmentCashTransaction?.id ?? null,
        },
        timestamp: serverTimestamp(),
      });

      return {
        expense: {
          ...existingExp,
          title: cleanTitle,
          reason: cleanReason,
          category: params.category,
          amount: fromHalalas(newAmountH),
          date: params.date,
          year: Number(params.year),
          notes: cleanNotes,
          lastEditReason: cleanEditReason,
          updatedAt: nowIso,
          updatedByUid: actorUid,
          updatedByName: actorName,
        },
        adjustmentCashTransaction,
      };
    });
  },

  async reverseExpenseAtomic(params: {
    expenseId: string;
    reason: string;
    reversalDate?: string;
  }): Promise<{
    expense: Expense;
    reversalCashTransaction: CashTransaction;
    alreadyProcessed: boolean;
  }> {
    enforceServiceAuth('expense:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('عكس وإلغاء المصروفات متاح لمدير الصندوق فقط.');
    }
    const cleanReason = params.reason?.trim() ?? '';
    if (cleanReason.length < 3) {
      throw new Error('يرجى إدخال سبب واضح لعكس وإلغاء المصروف (3 أحرف على الأقل).');
    }

    const reversalDate = params.reversalDate && isValidIsoDateString(params.reversalDate)
      ? params.reversalDate
      : getTodayIsoDate();
    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name ?? 'مدير الصندوق';
    const nowIso = new Date().toISOString();
    const revLockKey = `rev_expense_${params.expenseId}`;
    const cashRevIdempKey = `cash_rev_expense_${params.expenseId}`;

    return await runTransaction(db, async (transaction) => {
      const expRef = doc(db, 'expenses', params.expenseId);
      const revLockRef = doc(db, 'financial_transactions', revLockKey);
      const [expSnap, revLockSnap] = await Promise.all([
        transaction.get(expRef),
        transaction.get(revLockRef),
      ]);

      if (!expSnap.exists()) {
        throw new Error('سجل المصروف غير موجود.');
      }
      const existingExp = toExpense(expSnap);

      if (revLockSnap.exists() || isExpenseReversed(existingExp)) {
        const existingRevTxId = existingExp.reversalCashTransactionId || (revLockSnap.data()?.reference_id as string | undefined);
        const revTxSnap = existingRevTxId
          ? await transaction.get(doc(db, 'cash_transactions', existingRevTxId))
          : null;
        return {
          expense: existingExp,
          reversalCashTransaction: revTxSnap?.exists()
            ? toCashTransaction(revTxSnap)
            : {
                id: existingRevTxId || crypto.randomUUID(),
                direction: 'income',
                category: 'general_expense',
                amount: existingExp.amount,
                amountHalalas: toHalalas(existingExp.amount),
                date: reversalDate,
                year: existingExp.year,
                sourceType: 'general_expense',
                sourceId: existingExp.id,
                sourceRef: existingExp.operationNumber,
                entryType: 'reversal',
                status: 'معتمدة',
                description: `عكس مصروف (${existingExp.operationNumber})`,
                recordedBy: actorName,
                idempotencyKey: cashRevIdempKey,
                createdAt: nowIso,
              },
          alreadyProcessed: true,
        };
      }

      const amountHalalas = toHalalas(existingExp.amount);
      const revCashTxId = crypto.randomUUID();
      const revDesc = `عكس وإلغاء مصروف (${existingExp.operationNumber}): ${existingExp.title} — السبب: ${cleanReason}`;

      // Mark original expense as reversed without deleting historical record
      transaction.update(expRef, {
        status: 'معكوس',
        is_reversed: true,
        reversal_reason: cleanReason,
        reversed_at: nowIso,
        reversed_by_uid: actorUid,
        reversed_by_name: actorName,
        reversal_cash_transaction_id: revCashTxId,
        updated_at: serverTimestamp(),
        updated_by_uid: actorUid,
        updated_by_name: actorName,
      });

      // Append reversing income transaction to immutable Cash Ledger
      transaction.set(doc(db, 'cash_transactions', revCashTxId), {
        direction: 'income',
        category: 'general_expense',
        amount_halalas: amountHalalas,
        amountHalalas,
        date: reversalDate,
        year: existingExp.year,
        member_id: null,
        member_name: null,
        group_id: null,
        group_name: null,
        source_type: 'general_expense',
        source_id: existingExp.id,
        source_ref: existingExp.operationNumber,
        entry_type: 'reversal',
        status: 'معتمدة',
        reverses_tx_id: existingExp.cashTransactionId ?? null,
        description: revDesc,
        notes: cleanReason,
        recorded_by: actorName,
        recorded_by_uid: actorUid,
        idempotency_key: cashRevIdempKey,
        created_at: serverTimestamp(),
      });

      transaction.set(revLockRef, {
        type: 'expense_reversal',
        reference_id: revCashTxId,
        source_id: existingExp.id,
        idempotency_key: revLockKey,
        performed_by_uid: actorUid,
        created_at: serverTimestamp(),
      });

      transaction.set(doc(db, 'financial_transactions', cashRevIdempKey), {
        type: 'cash_transaction_reversal',
        reference_id: revCashTxId,
        source_id: existingExp.id,
        idempotency_key: cashRevIdempKey,
        performed_by_uid: actorUid,
        created_at: serverTimestamp(),
      });

      transaction.set(doc(db, 'audit_logs', crypto.randomUUID()), {
        action: 'expense_reversed',
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: activeActor?.role ?? 'مدير الصندوق',
        targetEntityType: 'expenses',
        targetEntityId: existingExp.id,
        details: {
          operationNumber: existingExp.operationNumber,
          title: existingExp.title,
          amount: existingExp.amount,
          reversalReason: cleanReason,
          reversalDate,
          reversalCashTransactionId: revCashTxId,
        },
        timestamp: serverTimestamp(),
      });

      return {
        expense: {
          ...existingExp,
          status: 'معكوس',
          isReversed: true,
          reversalReason: cleanReason,
          reversedAt: nowIso,
          reversedByUid: actorUid,
          reversedByName: actorName,
          reversalCashTransactionId: revCashTxId,
          updatedAt: nowIso,
        },
        reversalCashTransaction: {
          id: revCashTxId,
          direction: 'income',
          category: 'general_expense',
          amount: existingExp.amount,
          amountHalalas,
          date: reversalDate,
          year: existingExp.year,
          sourceType: 'general_expense',
          sourceId: existingExp.id,
          sourceRef: existingExp.operationNumber,
          entryType: 'reversal',
          status: 'معتمدة',
          reversesTxId: existingExp.cashTransactionId,
          description: revDesc,
          notes: cleanReason,
          recordedBy: actorName,
          recordedByUid: actorUid,
          idempotencyKey: cashRevIdempKey,
          createdAt: nowIso,
        },
        alreadyProcessed: false,
      };
    });
  },

  /**
   * Executes approved idempotent historical reconciliation actions into cash_transactions.
   * Never deletes historical records, skips already-migrated items, and refuses MANUAL_REVIEW_ORPHAN.
   */
  async executeHistoricalCashMigrationAtomic(
    actions: ReconciliationProposedAction[]
  ): Promise<{
    migratedCount: number;
    skippedCount: number;
    createdTransactions: CashTransaction[];
  }> {
    enforceServiceAuth('expense:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('ترحيل القيود التاريخية متاح لمدير الصندوق فقط.');
    }
    const executable = actions.filter((a) => a.actionType !== 'MANUAL_REVIEW_ORPHAN');
    if (executable.length === 0) {
      return { migratedCount: 0, skippedCount: 0, createdTransactions: [] };
    }

    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name ?? 'مدير الصندوق';

    const existingCash = await this.listCashTransactions();
    const existingKeys = new Set(existingCash.map((t) => t.idempotencyKey).filter(Boolean));

    const createdTransactions: CashTransaction[] = [];
    let skippedCount = 0;
    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    const nowIso = new Date().toISOString();

    for (const action of executable) {
      const safeKey = String(action.idempotencyKey).replace(/[^a-zA-Z0-9_\-:.]/g, '_');
      if (existingKeys.has(safeKey)) {
        skippedCount += 1;
        continue;
      }

      const lockSnap = await getDoc(doc(db, 'financial_transactions', safeKey));
      if (lockSnap.exists()) {
        skippedCount += 1;
        continue;
      }

      existingKeys.add(safeKey);
      const txId = crypto.randomUUID();
      const txObj: CashTransaction = {
        id: txId,
        direction: action.direction,
        category: action.category,
        amount: fromHalalas(action.amountHalalas),
        amountHalalas: action.amountHalalas,
        date: action.originalDate,
        year: action.year,
        memberId: action.memberId,
        memberName: action.memberName,
        groupId: action.groupId,
        groupName: action.groupName,
        sourceType: action.sourceType,
        sourceId: action.originalRecordId,
        sourceRef: action.originalRef,
        entryType: action.entryType ?? 'entry',
        status: 'معتمدة',
        description: action.description,
        notes: 'ترحيل آمن ومطابق من السجلات التاريخية',
        recordedBy: actorName,
        recordedByUid: actorUid,
        idempotencyKey: safeKey,
        createdAt: nowIso,
      };
      createdTransactions.push(txObj);

      ops.push((batch) =>
        batch.set(doc(db, 'cash_transactions', txId), {
          direction: txObj.direction,
          category: txObj.category,
          amount_halalas: txObj.amountHalalas,
          amountHalalas: txObj.amountHalalas,
          date: txObj.date,
          year: txObj.year,
          member_id: txObj.memberId ?? null,
          member_name: txObj.memberName ?? null,
          group_id: txObj.groupId ?? null,
          group_name: txObj.groupName ?? null,
          source_type: txObj.sourceType,
          source_id: txObj.sourceId,
          source_ref: txObj.sourceRef ?? null,
          entry_type: txObj.entryType ?? 'entry',
          status: 'معتمدة',
          description: txObj.description,
          notes: txObj.notes ?? '',
          recorded_by: actorName,
          recorded_by_uid: actorUid,
          idempotency_key: safeKey,
          created_at: serverTimestamp(),
        })
      );

      ops.push((batch) =>
        batch.set(doc(db, 'financial_transactions', safeKey), {
          type: 'historical_cash_migration',
          action_type: action.actionType,
          reference_id: txId,
          source_id: action.originalRecordId,
          idempotency_key: safeKey,
          performed_by_uid: actorUid,
          created_at: serverTimestamp(),
        })
      );

      if (action.actionType === 'ADD_EXPENSE_CASH_TX') {
        ops.push((batch) =>
          batch.update(doc(db, 'expenses', action.originalRecordId), {
            cash_transaction_id: txId,
            updated_at: serverTimestamp(),
          })
        );
      }
    }

    if (createdTransactions.length > 0) {
      ops.push((batch) =>
        batch.set(doc(db, 'audit_logs', crypto.randomUUID()), {
          action: 'historical_cash_ledger_reconciled',
          performedByUid: actorUid,
          performedByName: actorName,
          performedByRole: activeActor?.role ?? 'مدير الصندوق',
          targetEntityType: 'cash_transactions',
          details: {
            migratedCount: createdTransactions.length,
            skippedCount,
            actionTypes: Array.from(new Set(executable.map((a) => a.actionType))),
            createdCashTransactionIds: createdTransactions.map((t) => t.id),
          },
          timestamp: serverTimestamp(),
        })
      );

      await commitBatchedOps(ops);
    }

    return {
      migratedCount: createdTransactions.length,
      skippedCount,
      createdTransactions,
    };
  },

  // ==================== ATOMIC OPERATIONS (Expense + CashTransaction, MarriageAid + CashTransaction) ====================

  /**
   * Creates an expense and its corresponding cash transaction atomically via createExpenseAtomic.
   */
  async createExpenseWithCashTransaction(
    expenseData: {
      year: number;
      title: string;
      reason: string;
      category: string;
      amount: number;
      date: string;
      notes: string;
      recordedBy: string;
    },
    cashTxData: Omit<CashTransaction, 'id' | 'createdAt' | 'sourceId'>
  ): Promise<{ expense: Expense; cashTransaction: CashTransaction }> {
    const res = await this.createExpenseAtomic({
      ...expenseData,
      idempotencyKey: cashTxData.idempotencyKey,
    });
    return { expense: res.expense, cashTransaction: res.cashTransaction };
  },

  /**
   * Creates a marriage aid and optionally its cash transaction (if disbursed) atomically.
   */
  async createMarriageAidWithCashTransaction(
    aidData: Omit<MarriageAid, 'id'>,
    cashTxData?: Omit<CashTransaction, 'id' | 'createdAt' | 'sourceId'>
  ): Promise<{ marriageAid: MarriageAid; cashTransaction?: CashTransaction }> {
    enforceServiceAuth('marriage_aid:write');
    const aidId = crypto.randomUUID();
    const cashTxId = cashTxData ? crypto.randomUUID() : undefined;
    const now = serverTimestamp();

    const marriageAid: MarriageAid = {
      ...aidData,
      id: aidId,
      cashTransactionId: cashTxId,
    };

    const batch = writeBatch(db);
    batch.set(doc(db, 'marriage_aids', aidId), {
      member_id: marriageAid.memberId,
      member_name: marriageAid.memberName,
      national_id: marriageAid.nationalId,
      birth_date: marriageAid.birthDate,
      amount_halalas: Math.round(marriageAid.amount * 100),
      due_date: marriageAid.dueDate,
      disbursement_date: marriageAid.disbursementDate,
      status: marriageAid.status,
      notes: marriageAid.notes,
      cash_transaction_id: cashTxId ?? null,
      created_at: now,
    });

    let cashTransaction: CashTransaction | undefined;
    if (cashTxData && cashTxId) {
      cashTransaction = {
        ...cashTxData,
        id: cashTxId,
        sourceId: aidId,
        createdAt: now,
      };
      batch.set(doc(db, 'cash_transactions', cashTxId), {
        direction: cashTransaction.direction,
        category: cashTransaction.category,
        amount_halalas: Math.round(cashTransaction.amount * 100),
        amountHalalas: Math.round(cashTransaction.amount * 100),
        date: cashTransaction.date,
        year: cashTransaction.year,
        member_id: cashTransaction.memberId ?? null,
        member_name: cashTransaction.memberName ?? null,
        group_id: cashTransaction.groupId ?? null,
        group_name: cashTransaction.groupName ?? null,
        source_type: cashTransaction.sourceType,
        source_id: cashTransaction.sourceId,
        description: cashTransaction.description ?? '',
        notes: cashTransaction.notes ?? '',
        recorded_by: cashTransaction.recordedBy ?? '',
        idempotency_key: cashTransaction.idempotencyKey,
        created_at: now,
      });
    }

    await batch.commit();
    return { marriageAid, cashTransaction };
  },

  /**
   * Updates a marriage aid status to disbursed and creates the cash transaction atomically.
   */
  async disburseMarriageAidWithCashTransaction(
    aidId: string,
    disbursementDate: string,
    cashTxData: Omit<CashTransaction, 'id' | 'createdAt' | 'sourceId'>
  ): Promise<CashTransaction> {
    enforceServiceAuth('marriage_aid:write');
    const cashTxId = crypto.randomUUID();
    const now = serverTimestamp();

    const cashTransaction: CashTransaction = {
      ...cashTxData,
      id: cashTxId,
      sourceId: aidId,
      createdAt: now,
    };

    const batch = writeBatch(db);
    batch.update(doc(db, 'marriage_aids', aidId), {
      status: 'تم الصرف',
      disbursement_date: disbursementDate,
      cash_transaction_id: cashTxId,
    });
    batch.set(doc(db, 'cash_transactions', cashTxId), {
      direction: cashTransaction.direction,
      category: cashTransaction.category,
      amount_halalas: Math.round(cashTransaction.amount * 100),
      amountHalalas: Math.round(cashTransaction.amount * 100),
      date: cashTransaction.date,
      year: cashTransaction.year,
      member_id: cashTransaction.memberId ?? null,
      member_name: cashTransaction.memberName ?? null,
      group_id: cashTransaction.groupId ?? null,
      group_name: cashTransaction.groupName ?? null,
      source_type: cashTransaction.sourceType,
      source_id: cashTransaction.sourceId,
      description: cashTransaction.description ?? '',
      notes: cashTransaction.notes ?? '',
      recorded_by: cashTransaction.recordedBy ?? '',
      idempotency_key: cashTransaction.idempotencyKey,
      created_at: now,
    });
    await batch.commit();

    return cashTransaction;
  },

  async listFinancialTransactions(): Promise<any[]> {
    const ref = collection(db, 'financial_transactions');
    const q = query(ref, orderBy('created_at', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  },

  async checkIdempotency(key: string): Promise<string | null> {
    if (!key) return null;
    const ref = collection(db, 'financial_transactions');
    const q = query(ref, where('idempotency_key', '==', key), limit(1));
    const snap = await getDocs(q);
    if (snap.empty) return null;
    return snap.docs[0].id;
  },

  // Member Directory (for qitta managers to pick participants without full member data)
  async listMemberDirectory(): Promise<MemberDirectoryEntry[]> {
    if (activeActor && activeActor.role !== 'مدير الصندوق' && activeActor.role !== 'مسؤول القطات') {
      if (activeActor.role === 'رئيس المجموعة' && activeActor.groupId) {
        return this.listMemberDirectoryByGroup(activeActor.groupId);
      }
      throw new Error('ليس لديك صلاحية للوصول إلى دليل الأعضاء.');
    }
    if (!activeActor && !auth.currentUser) {
      throw new Error('غير مصرح: يجب تسجيل الدخول.');
    }
    const membersRef = collection(db, 'member_directory');
    const q = query(membersRef, orderBy('name'));
    const snap = await getDocs(q);
    return snap.docs.map(toMemberDirectory);
  },

  async listMemberDirectoryByGroup(groupId: string): Promise<MemberDirectoryEntry[]> {
    enforceServiceAuth('member:read', groupId);
    const membersRef = collection(db, 'member_directory');
    const q = query(membersRef, where('group_id', '==', groupId), where('member_status', '==', 'نشط'), orderBy('name'));
    const snap = await getDocs(q);
    return snap.docs.map(toMemberDirectory);
  },

  async createOrUpdateMemberDirectory(entry: MemberDirectoryEntry): Promise<void> {
    enforceServiceAuth('member:write');
    await setDoc(doc(db, 'member_directory', entry.id), {
      name: entry.name,
      group_id: entry.groupId,
      group_name: entry.groupName,
      member_status: entry.memberStatus,
      is_eligible: entry.isEligible !== undefined ? entry.isEligible : true,
      updated_at: serverTimestamp(),
    });
  },

  async deleteMemberDirectory(id: string): Promise<void> {
    enforceServiceAuth('member:write');
    await updateDoc(doc(db, 'member_directory', id), {
      member_status: 'موقوف',
      updated_at: serverTimestamp(),
    });
  },

  async syncMemberDirectoryFromMembers(
    membersInput?: Member[],
    directoryInput?: MemberDirectoryEntry[]
  ): Promise<{ synced: number; removed: number; skipped: number; total: number }> {
    enforceServiceAuth('member:write');

    const membersList = membersInput ?? (await this.listMembers({}));
    const existingDirMap = new Map<string, {
      name: string;
      groupId: string;
      groupName: string;
      memberStatus: string;
      isEligible: boolean;
      hasRequiredFields: boolean;
    }>();

    if (directoryInput) {
      directoryInput.forEach((d) => {
        existingDirMap.set(d.id, {
          name: String(d.name ?? '').trim(),
          groupId: String(d.groupId ?? '').trim(),
          groupName: String(d.groupName ?? '').trim(),
          memberStatus: d.memberStatus,
          isEligible: d.isEligible !== undefined ? Boolean(d.isEligible) : true,
          hasRequiredFields: Boolean(String(d.name ?? '').trim() && String(d.groupId ?? '').trim()),
        });
      });
    } else {
      const dirSnap = await getDocs(collection(db, 'member_directory'));
      dirSnap.docs.forEach((dSnap) => {
        const data = dSnap.data();
        const name = typeof data.name === 'string' ? data.name.trim() : '';
        const groupId = typeof data.group_id === 'string' ? data.group_id.trim() : '';
        const memberStatus = typeof data.member_status === 'string' ? data.member_status : '';
        existingDirMap.set(dSnap.id, {
          name,
          groupId,
          groupName: typeof data.group_name === 'string' ? data.group_name.trim() : '',
          memberStatus,
          isEligible: data.is_eligible !== undefined ? Boolean(data.is_eligible) : true,
          hasRequiredFields: Boolean(name && groupId && (memberStatus === 'نشط' || memberStatus === 'موقوف')),
        });
      });
    }

    const validIdRegex = /^[a-zA-Z0-9_\-:.]+$/;
    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    const seenMemberIds = new Set<string>();
    let synced = 0;
    let removed = 0;
    let skipped = 0;

    for (const m of membersList) {
      if (!m?.id || !validIdRegex.test(m.id) || m.id.length > 200) {
        skipped++;
        continue;
      }
      seenMemberIds.add(m.id);

      const cleanName = String(m.name ?? '').trim().slice(0, 120);
      const cleanGroupId = String(m.groupId ?? '').trim().slice(0, 128);
      const cleanGroupName = String(m.groupName ?? '').trim();
      const cleanStatus: 'نشط' | 'موقوف' = m.memberStatus === 'موقوف' ? 'موقوف' : 'نشط';
      const expectedEligible = isEligibleForFund(m.birthDate || '');

      if (!cleanName || !cleanGroupId) {
        skipped++;
        continue;
      }

      const existing = existingDirMap.get(m.id);
      const needsUpsert =
        !existing ||
        !existing.hasRequiredFields ||
        existing.name !== cleanName ||
        existing.groupId !== cleanGroupId ||
        existing.groupName !== cleanGroupName ||
        existing.memberStatus !== cleanStatus ||
        existing.isEligible !== expectedEligible;

      if (needsUpsert) {
        synced++;
        ops.push((batch) =>
          batch.set(doc(db, 'member_directory', m.id), {
            name: cleanName,
            group_id: cleanGroupId,
            group_name: cleanGroupName,
            member_status: cleanStatus,
            is_eligible: expectedEligible,
            updated_at: serverTimestamp(),
          })
        );
      }
    }

    for (const dirId of existingDirMap.keys()) {
      if (!seenMemberIds.has(dirId) && validIdRegex.test(dirId) && dirId.length <= 200) {
        removed++;
        ops.push((batch) => batch.delete(doc(db, 'member_directory', dirId)));
      }
    }

    if (ops.length > 0) {
      await commitBatchedOps(ops);
      if (activeActor) {
        this.logAuditAction({
          action: 'member_directory_synced',
          performedByUid: activeActor.id,
          performedByName: activeActor.name,
          performedByRole: activeActor.role,
          targetEntityType: 'member_directory',
          details: {
            synced,
            removed,
            skipped,
            totalMembers: membersList.length,
          },
        }).catch(() => {});
      }
    }

    return {
      synced,
      removed,
      skipped,
      total: membersList.length,
    };
  },

  // ==================== DUES MANAGEMENT ====================

  /**
   * Creates dues for active eligible members (15+ years) for a given year.
   * Uses deterministic doc IDs + chunked batched writes + idempotency guard.
   */
  async createDuesForYear(
    year: number,
    yearConfig: YearConfig,
    members: Member[],
    options?: { mode?: 'all_eligible' | 'missing_only'; yearConfigs?: YearConfig[] }
  ): Promise<{ created: number; skipped: number; enrolledMembersCount: number }> {
    enforceServiceAuth('subscription:write');
    const duesRef = collection(db, 'dues');
    const mode = options?.mode ?? 'all_eligible';
    const isFuture = isYearScheduledFuture(year, options?.yearConfigs ?? [yearConfig]);
    const initialStatus: Due['status'] = isFuture ? 'upcoming' : 'overdue';

    // Check existing dues for this year
    const existingDuesQuery = query(duesRef, where('year', '==', year));
    const existingSnap = await getDocs(existingDuesQuery);
    const existingKeys = new Set(
      existingSnap.docs.map(
        (d) => `${d.data().year}_${d.data().member_id}_${d.data().type}_${d.data().month_key ?? 'founding'}`
      )
    );
    const existingDocIds = new Set(existingSnap.docs.map((d) => d.id));
    const enrolledMemberIds = new Set(existingSnap.docs.map((d) => String(d.data().member_id)));

    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    let created = 0;
    let skipped = 0;
    const newlyEnrolledMemberIds = new Set<string>();

    const foundingHalalas = toHalalas(yearConfig.foundingFee);
    const monthlyHalalas = toHalalas(yearConfig.monthlyFee);
    const monthsCount = Math.min(12, Math.max(1, yearConfig.monthsCount ?? 12));

    for (const member of members) {
      if (!isMemberEligibleForDues(member)) {
        skipped++;
        continue;
      }
      if (mode === 'missing_only' && enrolledMemberIds.has(member.id)) {
        skipped++;
        continue;
      }

      // Founding fee due (one per member per year)
      const foundingKey = `${year}_${member.id}_founding_founding`;
      const foundingDueId = buildDueDocId(year, member.id, 'founding');
      if (
        foundingHalalas > 0 &&
        !existingKeys.has(foundingKey) &&
        !existingDocIds.has(foundingDueId)
      ) {
        existingKeys.add(foundingKey);
        existingDocIds.add(foundingDueId);
        newlyEnrolledMemberIds.add(member.id);
        ops.push((batch) =>
          batch.set(doc(duesRef, foundingDueId), {
            member_id: member.id,
            member_name: member.name,
            national_id: member.nationalId,
            group_id: member.groupId,
            group_name: member.groupName,
            year,
            type: 'founding',
            month_key: null,
            amount_due_halalas: foundingHalalas,
            amount_paid_halalas: 0,
            amount_remaining_halalas: foundingHalalas,
            status: initialStatus,
            created_at: serverTimestamp(),
            updated_at: serverTimestamp(),
          })
        );
        created++;
      }

      // Monthly dues for each month in the period
      for (let monthIdx = 0; monthIdx < monthsCount; monthIdx++) {
        const monthlyKey = `${year}_${member.id}_monthly_${monthIdx}`;
        const monthlyDueId = buildDueDocId(year, member.id, 'monthly', monthIdx);
        if (
          monthlyHalalas > 0 &&
          !existingKeys.has(monthlyKey) &&
          !existingDocIds.has(monthlyDueId)
        ) {
          existingKeys.add(monthlyKey);
          existingDocIds.add(monthlyDueId);
          newlyEnrolledMemberIds.add(member.id);
          ops.push((batch) =>
            batch.set(doc(duesRef, monthlyDueId), {
              member_id: member.id,
              member_name: member.name,
              national_id: member.nationalId,
              group_id: member.groupId,
              group_name: member.groupName,
              year,
              type: 'monthly',
              month_key: monthIdx,
              amount_due_halalas: monthlyHalalas,
              amount_paid_halalas: 0,
              amount_remaining_halalas: monthlyHalalas,
              status: initialStatus,
              created_at: serverTimestamp(),
              updated_at: serverTimestamp(),
            })
          );
          created++;
        }
      }
    }

    if (ops.length > 0) {
      await commitBatchedOps(ops);
      if (activeActor) {
        this.logAuditAction({
          action: 'dues_generated',
          performedByUid: activeActor.id,
          performedByName: activeActor.name,
          performedByRole: activeActor.role,
          targetEntityType: 'dues',
          targetEntityId: String(year),
          details: {
            year,
            mode,
            createdDues: created,
            enrolledMembersCount: newlyEnrolledMemberIds.size,
            foundingFee: yearConfig.foundingFee,
            monthlyFee: yearConfig.monthlyFee,
            monthsCount,
          },
        }).catch(() => {});
      }
    }

    return { created, skipped, enrolledMembersCount: newlyEnrolledMemberIds.size };
  },

  /**
   * Initializes missing dues for a single eligible member in a specific year
   * using deterministic doc IDs without overwriting any existing dues.
   */
  async ensureMemberDuesForYear(
    member: Member,
    year: number,
    yearConfig: YearConfig,
    yearConfigs: YearConfig[] = [yearConfig]
  ): Promise<{ created: number }> {
    return this.createDuesForYear(year, yearConfig, [member], {
      mode: 'missing_only',
      yearConfigs,
    });
  },

  /**
   * Safely updates ONLY completely unpaid dues for a year after a fee change.
   * Paid and partially paid dues (plus existing payment records) are strictly protected.
   */
  async updateDuesForYearConfig(
    year: number,
    yearConfig: YearConfig,
    options?: { reason?: string; yearConfigs?: YearConfig[] }
  ): Promise<{ updated: number; protected: number }> {
    enforceServiceAuth('subscription:write');
    const duesRef = collection(db, 'dues');
    const q = query(duesRef, where('year', '==', year));
    const snap = await getDocs(q);

    if (snap.empty) return { updated: 0, protected: 0 };

    const isFuture = isYearScheduledFuture(year, options?.yearConfigs ?? [yearConfig]);
    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    let updated = 0;
    let protectedCount = 0;

    for (const docSnap of snap.docs) {
      const dueData = docSnap.data();
      const amountPaidHalalas = Number(dueData.amount_paid_halalas ?? 0);
      const existingDueHalalas = Number(dueData.amount_due_halalas ?? 0);
      const existingRemainingHalalas = Number(dueData.amount_remaining_halalas ?? 0);

      // Strictly protect paid and partially paid dues
      if (
        dueData.status === 'paid' ||
        dueData.status === 'partial' ||
        amountPaidHalalas > 0 ||
        (existingDueHalalas > 0 && existingRemainingHalalas === 0)
      ) {
        protectedCount++;
        continue;
      }

      if (dueData.type === 'monthly' && Number(dueData.month_key ?? 0) >= (yearConfig.monthsCount ?? 12)) {
        protectedCount++;
        continue;
      }

      const newAmountDue =
        dueData.type === 'founding'
          ? yearConfig.foundingFee
          : yearConfig.monthlyFee;
      const newAmountDueHalalas = toHalalas(newAmountDue);

      const newStatus: Due['status'] =
        newAmountDueHalalas <= 0 ? 'paid' : isFuture ? 'upcoming' : 'overdue';

      ops.push((batch) =>
        batch.update(docSnap.ref, {
          amount_due_halalas: newAmountDueHalalas,
          amount_remaining_halalas: newAmountDueHalalas,
          status: newStatus,
          original_amount_due_halalas:
            dueData.original_amount_due_halalas ?? existingDueHalalas,
          fee_adjustment_reason: options?.reason ?? 'تعديل رسوم السنة المالية',
          fee_adjusted_at: serverTimestamp(),
          updated_at: serverTimestamp(),
        })
      );
      updated++;
    }

    if (ops.length > 0) {
      await commitBatchedOps(ops);
    }
    return { updated, protected: protectedCount };
  },

  async listDues(params?: { year?: number; memberId?: string; groupId?: string; type?: DueType; status?: string }): Promise<Due[]> {
    const effectiveGroupId =
      activeActor?.role === 'رئيس المجموعة' ? activeActor.groupId : params?.groupId;
    enforceServiceAuth('overdue:read', params?.groupId ?? effectiveGroupId);

    const duesRef = collection(db, 'dues');
    let q = query(duesRef, orderBy('created_at', 'desc'));

    if (effectiveGroupId) {
      q = query(duesRef, where('group_id', '==', effectiveGroupId));
    } else if (params?.year) {
      q = query(duesRef, where('year', '==', params.year));
    } else if (params?.memberId) {
      q = query(duesRef, where('member_id', '==', params.memberId));
    } else if (params?.type) {
      q = query(duesRef, where('type', '==', params.type));
    } else if (params?.status) {
      q = query(duesRef, where('status', '==', params.status));
    }

    const snap = await getDocs(q);
    let dues = snap.docs.map(toDue);

    // Apply multiple filters in memory if needed
    if (params?.year) {
      dues = dues.filter(d => d.year === params.year);
    }
    if (params?.memberId) {
      dues = dues.filter(d => d.memberId === params.memberId);
    }
    if (effectiveGroupId) {
      dues = dues.filter(d => d.groupId === effectiveGroupId);
    }
    if (params?.type) {
      dues = dues.filter(d => d.type === params.type);
    }
    if (params?.status) {
      dues = dues.filter(d => d.status === params.status);
    }

    dues.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    return dues;
  },

  async getDuesForMemberYear(memberId: string, year: number): Promise<Due[]> {
    enforceServiceAuth('overdue:read');
    const duesRef = collection(db, 'dues');
    const q = query(duesRef, where('member_id', '==', memberId), where('year', '==', year), orderBy('created_at', 'asc'));
    const snap = await getDocs(q);
    const items = snap.docs.map(toDue);
    if (activeActor?.role === 'رئيس المجموعة') {
      return items.filter(d => d.groupId === activeActor?.groupId);
    }
    return items;
  },

  async getDueById(id: string): Promise<Due | null> {
    enforceServiceAuth('overdue:read');
    const snap = await getDoc(doc(db, 'dues', id));
    if (!snap.exists()) return null;
    const due = toDue(snap);
    if (activeActor?.role === 'رئيس المجموعة' && due.groupId !== activeActor.groupId) {
      throw new Error('غير مصرح بالوصول إلى مستحق لمجموعة أخرى.');
    }
    return due;
  },

  /**
   * Atomically records a payment, updates dues, generates sequential receipt number,
   * creates payment record with structured allocations, creates linked cash transaction,
   * writes idempotency lock inside the same Firestore transaction, and writes audit log.
   */
  async recordPaymentAtomic(data: {
    payment: Omit<PaymentRecord, 'id'>;
    duesToUpdate: { dueId: string; paidAmount: number; allocatedHalalas?: number }[];
    cashTransaction: Omit<CashTransaction, 'id' | 'createdAt'> & { idempotencyKey: string };
    submissionIdempotencyKey?: string;
  }): Promise<{ paymentId: string; cashTransactionId: string; receiptNumber: string }> {
    enforceServiceAuth('payment:write', data.payment.groupId);
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('تسجيل المدفوعات متاح لمدير الصندوق فقط.');
    }

    const { payment, duesToUpdate, cashTransaction } = data;
    if (!duesToUpdate || duesToUpdate.length === 0) {
      throw new Error('يجب تحديد مستحق واحد على الأقل.');
    }

    const paymentH = toHalalas(payment.amount);
    if (paymentH <= 0) {
      throw new Error('يجب أن يكون مبلغ الدفعة أكبر من صفر.');
    }

    const uniqueDueIds = new Set(duesToUpdate.map((d) => d.dueId));
    if (uniqueDueIds.size !== duesToUpdate.length) {
      throw new Error('لا يمكن تكرار نفس المستحق في الدفعة الواحدة.');
    }

    const rawIdempKey =
      data.submissionIdempotencyKey ||
      payment.idempotencyKey ||
      cashTransaction.idempotencyKey;
    const safeIdempKey = String(rawIdempKey).replace(/[^a-zA-Z0-9_\-:.]/g, '_');
    const cashIdempotencyKey = `cash_${safeIdempKey}`;

    const actorUid = auth.currentUser?.uid || activeActor?.id || 'system';
    const actorName = activeActor?.name ?? payment.recordedByName ?? 'مدير الصندوق';

    return await runTransaction(db, async (transaction) => {
      // 1. ALL READS FIRST (Firestore transaction requirement)
      const idempRef = doc(db, 'financial_transactions', safeIdempKey);
      const idempSnap = await transaction.get(idempRef);
      if (idempSnap.exists()) {
        throw new Error('تم تسجيل هذه الدفعة مسبقاً (منع التكرار).');
      }

      const memberRef = doc(db, 'members', payment.memberId);
      const memberSnap = await transaction.get(memberRef);
      if (!memberSnap.exists()) {
        throw new Error('العضو المحدد غير موجود في قاعدة البيانات.');
      }

      const yearConfigRef = doc(db, 'year_configs', String(payment.year));
      const yearConfigSnap = await transaction.get(yearConfigRef);
      const isFutureYear = yearConfigSnap.exists() && yearConfigSnap.data().status === 'قادمة';

      const receiptCounterRef = doc(db, 'counters', 'payments_receipt');
      const receiptCounterSnap = await transaction.get(receiptCounterRef);

      const dueRefs = duesToUpdate.map((d) => doc(db, 'dues', d.dueId));
      const dueSnaps = await Promise.all(dueRefs.map((ref) => transaction.get(ref)));

      let sumAllocH = 0;
      const computedAllocations: Record<string, any>[] = [];

      for (let i = 0; i < duesToUpdate.length; i++) {
        const dueSnap = dueSnaps[i];
        const dueUpdate = duesToUpdate[i];
        if (!dueSnap.exists()) {
          throw new Error(`المستحق ${dueUpdate.dueId} غير موجود.`);
        }
        const dueData = dueSnap.data();
        if (dueData.member_id !== payment.memberId || Number(dueData.year) !== Number(payment.year)) {
          throw new Error(`المستحق ${dueUpdate.dueId} لا يطابق العضو أو السنة المحددة.`);
        }

        const dueH = Number(dueData.amount_due_halalas ?? 0);
        const paidBeforeH = Number(dueData.amount_paid_halalas ?? 0);
        const remainingBeforeH = Number(dueData.amount_remaining_halalas ?? Math.max(0, dueH - paidBeforeH));
        const allocH = dueUpdate.allocatedHalalas ?? toHalalas(dueUpdate.paidAmount);

        if (allocH <= 0) {
          throw new Error(`المبلغ المخصص للمستحق ${dueUpdate.dueId} يجب أن يكون أكبر من صفر.`);
        }
        if (allocH > remainingBeforeH) {
          throw new Error(`المبلغ المدفوع يتجاوز المتبقي في المستحق ${dueUpdate.dueId}.`);
        }

        sumAllocH += allocH;
        const newPaidH = paidBeforeH + allocH;
        const newRemainingH = Math.max(0, dueH - newPaidH);
        const dueLabel = getDueDisplayLabel({
          type: dueData.type,
          monthKey: dueData.month_key ?? undefined,
        });

        computedAllocations.push({
          due_id: dueUpdate.dueId,
          type: dueData.type,
          month_key: dueData.type === 'monthly' ? Number(dueData.month_key ?? 0) : null,
          label: dueLabel,
          year: Number(dueData.year),
          amount_due_before_halalas: dueH,
          amount_paid_before_halalas: paidBeforeH,
          amount_remaining_before_halalas: remainingBeforeH,
          allocated_halalas: allocH,
          amount_remaining_after_halalas: newRemainingH,
        });
      }

      if (sumAllocH !== paymentH) {
        throw new Error('مجموع المبالغ المخصصة على المستحقات لا يطابق إجمالي مبلغ الدفعة.');
      }

      // 2. ALL WRITES
      const nextReceiptSeq = (receiptCounterSnap.exists() ? Number(receiptCounterSnap.data().value ?? 0) : 0) + 1;
      const receiptNumber = `REC-${payment.year}-${String(nextReceiptSeq).padStart(5, '0')}`;
      transaction.set(receiptCounterRef, { value: nextReceiptSeq }, { merge: true });

      for (let i = 0; i < duesToUpdate.length; i++) {
        const dueRef = dueRefs[i];
        const dueData = dueSnaps[i].data()!;
        const alloc = computedAllocations[i];
        const dueH = Number(dueData.amount_due_halalas ?? 0);
        const newPaidH = Number(dueData.amount_paid_halalas ?? 0) + Number(alloc.allocated_halalas);
        const newRemainingH = Math.max(0, dueH - newPaidH);
        const newStatus = computeDueStatus(dueH, newPaidH, isFutureYear);

        transaction.update(dueRef, {
          amount_paid_halalas: newPaidH,
          amount_remaining_halalas: newRemainingH,
          status: newStatus,
          updated_at: serverTimestamp(),
        });
      }

      const paymentId = crypto.randomUUID();
      const cashTxId = crypto.randomUUID();
      const paymentRef = doc(db, 'payments', paymentId);
      const paymentStatus = payment.remainingAmount > 0 ? 'مدفوع جزئياً' : 'مكتمل';

      transaction.set(paymentRef, {
        receipt_number: receiptNumber,
        entry_type: 'payment',
        is_reversed: false,
        member_id: payment.memberId,
        member_name: payment.memberName,
        national_id: payment.nationalId,
        group_id: payment.groupId ?? '',
        group_name: payment.groupName,
        year: payment.year,
        months_label: payment.monthsLabel,
        allocated_to_founding_halalas: Math.round((payment.allocatedToFounding ?? 0) * 100),
        allocated_month_indices: payment.allocatedMonthIndices ?? [],
        allocations: computedAllocations,
        due_halalas_snapshot: toHalalas(payment.dueAmount),
        amount_halalas: paymentH,
        remaining_halalas_snapshot: toHalalas(payment.remainingAmount),
        payment_method: payment.paymentMethod,
        date: payment.date,
        status: paymentStatus,
        notes: payment.notes ?? '',
        recorded_by_uid: actorUid,
        recorded_by_name: actorName,
        cash_transaction_id: cashTxId,
        idempotency_key: safeIdempKey,
        created_at: serverTimestamp(),
      });

      const cashTxRef = doc(db, 'cash_transactions', cashTxId);
      transaction.set(cashTxRef, {
        direction: cashTransaction.direction,
        category: cashTransaction.category,
        amount_halalas: paymentH,
        amountHalalas: paymentH,
        date: cashTransaction.date,
        year: cashTransaction.year,
        member_id: cashTransaction.memberId ?? null,
        member_name: cashTransaction.memberName ?? null,
        group_id: cashTransaction.groupId ?? null,
        group_name: cashTransaction.groupName ?? null,
        source_type: cashTransaction.sourceType,
        source_id: paymentId,
        description: `سداد اشتراك (${receiptNumber}): ${payment.memberName} - سنة ${payment.year}`,
        notes: cashTransaction.notes ?? '',
        recorded_by: actorName,
        idempotency_key: cashIdempotencyKey,
        created_at: serverTimestamp(),
      });

      transaction.set(idempRef, {
        idempotency_key: safeIdempKey,
        type: 'payment',
        reference_id: paymentId,
        receipt_number: receiptNumber,
        created_at: serverTimestamp(),
      });

      const finTxRefCash = doc(db, 'financial_transactions', cashIdempotencyKey);
      transaction.set(finTxRefCash, {
        idempotency_key: cashIdempotencyKey,
        type: 'cash_transaction',
        reference_id: cashTxId,
        created_at: serverTimestamp(),
      });

      const auditId = crypto.randomUUID();
      transaction.set(doc(db, 'audit_logs', auditId), {
        action: 'payment_recorded',
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: activeActor?.role ?? 'مدير الصندوق',
        targetEntityType: 'payments',
        targetEntityId: paymentId,
        details: {
          receiptNumber,
          memberId: payment.memberId,
          memberName: payment.memberName,
          year: payment.year,
          amount: payment.amount,
          status: paymentStatus,
          allocationsCount: computedAllocations.length,
        },
        timestamp: serverTimestamp(),
      });

      return { paymentId, cashTransactionId: cashTxId, receiptNumber };
    });
  },

  /**
   * Documented, Fund-Manager-only atomic payment reversal.
   * Keeps original payment intact & marked is_reversed=true, creates a reversal payment entry,
   * creates a reversing cash_transaction (expense/subscription), reverts affected dues balances/statuses,
   * and writes an immutable audit log.
   */
  async reversePaymentAtomic(params: {
    paymentId: string;
    reason: string;
    reversalDate?: string;
  }): Promise<{ reversalId: string; reversalReceiptNumber: string; cashTransactionId: string }> {
    enforceServiceAuth('payment:write');
    if (activeActor?.role !== 'مدير الصندوق') {
      throw new Error('عكس أو تصحيح المدفوعات متاح لمدير الصندوق فقط.');
    }

    const cleanReason = String(params.reason ?? '').trim();
    if (cleanReason.length < 3) {
      throw new Error('يجب إدخال سبب واضح وموثق لعملية عكس السداد (3 أحرف على الأقل).');
    }

    const reversalDate = params.reversalDate || getTodayIsoDate();
    const idempKey = `reversal_${params.paymentId}`;
    const cashRevIdempKey = `cash_reversal_${params.paymentId}`;
    const actorUid = auth.currentUser?.uid || activeActor.id;
    const actorName = activeActor.name;

    return await runTransaction(db, async (transaction) => {
      const idempRef = doc(db, 'financial_transactions', idempKey);
      const idempSnap = await transaction.get(idempRef);
      if (idempSnap.exists()) {
        throw new Error('تم عكس هذه الدفعة مسبقاً ولا يمكن عكسها مرة أخرى.');
      }

      const origPaymentRef = doc(db, 'payments', params.paymentId);
      const origSnap = await transaction.get(origPaymentRef);
      if (!origSnap.exists()) {
        throw new Error('عملية السداد المطلوب عكسها غير موجودة.');
      }

      const origData = origSnap.data();
      if (origData.is_reversed === true || origData.entry_type === 'reversal') {
        throw new Error('هذه العملية معكوسة مسبقاً أو هي قيد عكس فعلاً.');
      }

      const yearConfigRef = doc(db, 'year_configs', String(origData.year));
      const yearConfigSnap = await transaction.get(yearConfigRef);
      const isFutureYear = yearConfigSnap.exists() && yearConfigSnap.data().status === 'قادمة';

      const receiptCounterRef = doc(db, 'counters', 'payments_receipt');
      const receiptCounterSnap = await transaction.get(receiptCounterRef);

      // Build list of (dueId, allocatedHalalas) to revert
      let revertItems: { dueId: string; allocatedHalalas: number; label: string }[] = [];
      if (Array.isArray(origData.allocations) && origData.allocations.length > 0) {
        revertItems = origData.allocations
          .map((a: any) => ({
            dueId: String(a.due_id ?? a.dueId ?? ''),
            allocatedHalalas: Number(a.allocated_halalas ?? 0),
            label: String(a.label ?? ''),
          }))
          .filter((x) => x.dueId && x.allocatedHalalas > 0);
      } else {
        // Legacy fallback using founding + month indices
        let remainingToAssignH = Number(origData.amount_halalas ?? 0);
        const foundingAllocH = Math.min(
          remainingToAssignH,
          Number(origData.allocated_to_founding_halalas ?? 0)
        );
        if (foundingAllocH > 0) {
          revertItems.push({
            dueId: buildDueDocId(origData.year, origData.member_id, 'founding'),
            allocatedHalalas: foundingAllocH,
            label: 'رسوم التأسيس',
          });
          remainingToAssignH -= foundingAllocH;
        }
        const monthIndices: number[] = Array.isArray(origData.allocated_month_indices)
          ? origData.allocated_month_indices
          : [];
        if (monthIndices.length > 0 && remainingToAssignH > 0) {
          const perMonthH = Math.floor(remainingToAssignH / monthIndices.length);
          let remMod = remainingToAssignH % monthIndices.length;
          for (const mIdx of monthIndices) {
            const takeH = perMonthH + (remMod > 0 ? 1 : 0);
            if (remMod > 0) remMod--;
            if (takeH > 0) {
              revertItems.push({
                dueId: buildDueDocId(origData.year, origData.member_id, 'monthly', mIdx),
                allocatedHalalas: takeH,
                label: getDueDisplayLabel({ type: 'monthly', monthKey: mIdx }),
              });
            }
          }
        }
      }

      const dueRefs = revertItems.map((item) => doc(db, 'dues', item.dueId));
      const dueSnaps = await Promise.all(dueRefs.map((ref) => transaction.get(ref)));

      // ALL WRITES
      const nextReceiptSeq = (receiptCounterSnap.exists() ? Number(receiptCounterSnap.data().value ?? 0) : 0) + 1;
      const reversalReceiptNumber = `REV-${origData.year}-${String(nextReceiptSeq).padStart(5, '0')}`;
      transaction.set(receiptCounterRef, { value: nextReceiptSeq }, { merge: true });

      const reversalAllocations: Record<string, any>[] = [];
      for (let i = 0; i < revertItems.length; i++) {
        const dueSnap = dueSnaps[i];
        const item = revertItems[i];
        if (!dueSnap.exists()) continue;
        const dueData = dueSnap.data()!;
        const dueH = Number(dueData.amount_due_halalas ?? 0);
        const currPaidH = Number(dueData.amount_paid_halalas ?? 0);
        const newPaidH = Math.max(0, currPaidH - item.allocatedHalalas);
        const newRemH = Math.max(0, dueH - newPaidH);
        const newStatus = computeDueStatus(dueH, newPaidH, isFutureYear);

        transaction.update(dueRefs[i], {
          amount_paid_halalas: newPaidH,
          amount_remaining_halalas: newRemH,
          status: newStatus,
          updated_at: serverTimestamp(),
        });

        reversalAllocations.push({
          due_id: item.dueId,
          type: dueData.type,
          month_key: dueData.type === 'monthly' ? Number(dueData.month_key ?? 0) : null,
          label: item.label || getDueDisplayLabel({ type: dueData.type, monthKey: dueData.month_key }),
          year: Number(dueData.year),
          amount_due_before_halalas: dueH,
          amount_paid_before_halalas: currPaidH,
          amount_remaining_before_halalas: Math.max(0, dueH - currPaidH),
          allocated_halalas: item.allocatedHalalas,
          amount_remaining_after_halalas: newRemH,
        });
      }

      const reversalId = crypto.randomUUID();
      const revCashId = crypto.randomUUID();
      const origAmountH = Number(origData.amount_halalas ?? 0);

      // Update original payment to mark it reversed without overwriting its financial amounts
      transaction.update(origPaymentRef, {
        is_reversed: true,
        status: 'معكوس',
        reversed_at: serverTimestamp(),
        reversed_by_uid: actorUid,
        reversed_by_name: actorName,
        reversal_reason: cleanReason,
        reversal_payment_id: reversalId,
      });

      // Insert reversal ledger entry
      transaction.set(doc(db, 'payments', reversalId), {
        receipt_number: reversalReceiptNumber,
        entry_type: 'reversal',
        is_reversed: false,
        reversed_payment_id: params.paymentId,
        reversal_reason: cleanReason,
        member_id: origData.member_id,
        member_name: origData.member_name,
        national_id: origData.national_id ?? '',
        group_id: origData.group_id ?? '',
        group_name: origData.group_name ?? '',
        year: origData.year,
        months_label: `عكس قيد (${origData.receipt_number ?? params.paymentId.slice(0, 8)}): ${origData.months_label ?? ''}`,
        allocated_to_founding_halalas: origData.allocated_to_founding_halalas ?? 0,
        allocated_month_indices: origData.allocated_month_indices ?? [],
        allocations: reversalAllocations,
        due_halalas_snapshot: origData.due_halalas_snapshot ?? origAmountH,
        amount_halalas: origAmountH,
        remaining_halalas_snapshot: origData.remaining_halalas_snapshot ?? 0,
        payment_method: origData.payment_method ?? 'نقدي',
        date: reversalDate,
        status: 'معكوس',
        notes: `سبب العكس: ${cleanReason}`,
        recorded_by_uid: actorUid,
        recorded_by_name: actorName,
        cash_transaction_id: revCashId,
        idempotency_key: idempKey,
        created_at: serverTimestamp(),
      });

      // Reversing cash transaction (expense reducing fund subscription cash)
      transaction.set(doc(db, 'cash_transactions', revCashId), {
        direction: 'expense',
        category: 'subscription',
        amount_halalas: origAmountH,
        amountHalalas: origAmountH,
        date: reversalDate,
        year: origData.year,
        member_id: origData.member_id ?? null,
        member_name: origData.member_name ?? null,
        group_id: origData.group_id ?? null,
        group_name: origData.group_name ?? null,
        source_type: 'subscription',
        source_id: reversalId,
        description: `عكس سداد اشتراك (${origData.receipt_number ?? params.paymentId.slice(0, 8)}): ${origData.member_name} — ${cleanReason}`,
        notes: cleanReason,
        recorded_by: actorName,
        idempotency_key: cashRevIdempKey,
        created_at: serverTimestamp(),
      });

      transaction.set(idempRef, {
        idempotency_key: idempKey,
        type: 'payment_reversal',
        reference_id: reversalId,
        reversed_payment_id: params.paymentId,
        receipt_number: reversalReceiptNumber,
        created_at: serverTimestamp(),
      });

      transaction.set(doc(db, 'financial_transactions', cashRevIdempKey), {
        idempotency_key: cashRevIdempKey,
        type: 'cash_transaction',
        reference_id: revCashId,
        created_at: serverTimestamp(),
      });

      const auditId = crypto.randomUUID();
      transaction.set(doc(db, 'audit_logs', auditId), {
        action: 'payment_reversed',
        performedByUid: actorUid,
        performedByName: actorName,
        performedByRole: activeActor?.role ?? 'مدير الصندوق',
        targetEntityType: 'payments',
        targetEntityId: params.paymentId,
        details: {
          originalPaymentId: params.paymentId,
          originalReceiptNumber: origData.receipt_number ?? null,
          reversalId,
          reversalReceiptNumber,
          memberId: origData.member_id,
          memberName: origData.member_name,
          year: origData.year,
          amount: fromHalalas(origAmountH),
          reason: cleanReason,
        },
        timestamp: serverTimestamp(),
      });

      return { reversalId, reversalReceiptNumber, cashTransactionId: revCashId };
    });
  },

  async listPaymentsForMemberYear(memberId: string, year: number): Promise<PaymentRecord[]> {
    enforceServiceAuth('payment:read');
    const paymentsRef = collection(db, 'payments');
    const q = query(paymentsRef, where('member_id', '==', memberId), where('year', '==', year), orderBy('date', 'desc'));
    const snap = await getDocs(q);
    const items = snap.docs.map(toPayment);
    if (activeActor?.role === 'رئيس المجموعة') {
      return items.filter(p => p.groupId === activeActor?.groupId);
    }
    return items;
  },

  // ==================== CASH TRANSACTIONS ====================

  async listCashTransactions(params?: { year?: number; memberId?: string; groupId?: string; category?: CashTransactionCategory; direction?: CashTransactionDirection }): Promise<CashTransaction[]> {
    enforceServiceAuth('cash_transaction:read', params?.groupId);
    const txRef = collection(db, 'cash_transactions');
    let q = query(txRef, orderBy('created_at', 'desc'));

    if (params?.year) {
      q = query(txRef, where('year', '==', params.year), orderBy('created_at', 'desc'));
    } else if (params?.memberId) {
      q = query(txRef, where('member_id', '==', params.memberId), orderBy('created_at', 'desc'));
    } else if (params?.groupId) {
      q = query(txRef, where('group_id', '==', params.groupId), orderBy('created_at', 'desc'));
    } else if (params?.category) {
      q = query(txRef, where('category', '==', params.category), orderBy('created_at', 'desc'));
    } else if (params?.direction) {
      q = query(txRef, where('direction', '==', params.direction), orderBy('created_at', 'desc'));
    }

    const snap = await getDocs(q);
    return annotateCashTransactionsRunningBalance(snap.docs.map(toCashTransaction));
  },

  async checkCashTransactionIdempotency(idempotencyKey: string): Promise<string | null> {
    if (!idempotencyKey) return null;
    const ref = collection(db, 'cash_transactions');
    const q = query(ref, where('idempotency_key', '==', idempotencyKey), limit(1));
    const snap = await getDocs(q);
    if (snap.empty) return null;
    return snap.docs[0].id;
  },

  async createCashTransaction(data: Omit<CashTransaction, 'id' | 'createdAt'>): Promise<CashTransaction> {
    enforceServiceAuth('expense:write');
    const existingId = await this.checkCashTransactionIdempotency(data.idempotencyKey);
    if (existingId) {
      const existing = await getDoc(doc(db, 'cash_transactions', existingId));
      if (existing.exists()) return toCashTransaction(existing);
    }
    const id = crypto.randomUUID();
    const tx: CashTransaction = { ...data, id, createdAt: serverTimestamp() };
    await setDoc(doc(db, 'cash_transactions', id), {
      direction: tx.direction,
      category: tx.category,
      amount_halalas: Math.round(tx.amount * 100),
      amountHalalas: Math.round(tx.amount * 100),
      date: tx.date,
      year: tx.year,
      member_id: tx.memberId ?? null,
      member_name: tx.memberName ?? null,
      group_id: tx.groupId ?? null,
      group_name: tx.groupName ?? null,
      source_type: tx.sourceType,
      source_id: tx.sourceId,
      description: tx.description ?? '',
      notes: tx.notes ?? '',
      recorded_by: tx.recordedBy ?? '',
      idempotency_key: tx.idempotencyKey,
      created_at: serverTimestamp(),
    });
    return tx;
  },

  async createCashTransactionAtomic(data: Omit<CashTransaction, 'id' | 'createdAt'>): Promise<CashTransaction> {
    enforceServiceAuth('expense:write');
    const existingId = await this.checkCashTransactionIdempotency(data.idempotencyKey);
    if (existingId) {
      const existing = await getDoc(doc(db, 'cash_transactions', existingId));
      if (existing.exists()) return toCashTransaction(existing);
    }
    const id = crypto.randomUUID();
    const tx: CashTransaction = { ...data, id, createdAt: serverTimestamp() };
    const batch = writeBatch(db);
    batch.set(doc(db, 'cash_transactions', id), {
      direction: tx.direction,
      category: tx.category,
      amount_halalas: Math.round(tx.amount * 100),
      amountHalalas: Math.round(tx.amount * 100),
      date: tx.date,
      year: tx.year,
      member_id: tx.memberId ?? null,
      member_name: tx.memberName ?? null,
      group_id: tx.groupId ?? null,
      group_name: tx.groupName ?? null,
      source_type: tx.sourceType,
      source_id: tx.sourceId,
      description: tx.description ?? '',
      notes: tx.notes ?? '',
      recorded_by: tx.recordedBy ?? '',
      idempotency_key: tx.idempotencyKey,
      created_at: serverTimestamp(),
    });
    await batch.commit();
    return tx;
  },

  // ==================== OVERDUE QUERIES ====================

  /**
   * Gets overdue dues grouped by member and year, for the overdue page.
   * Returns dues with amountRemaining > 0 and status !== 'paid' and not future upcoming.
   */
  async getOverdueDues(params?: { year?: number; groupId?: string; memberId?: string }): Promise<{
    memberId: string;
    memberName: string;
    nationalId: string;
    groupId: string;
    groupName: string;
    year: number;
    dues: Due[];
    totalRemaining: number;
    overdueMonths: string[];
  }[]> {
    const effectiveGroupId =
      activeActor?.role === 'رئيس المجموعة' ? activeActor.groupId : params?.groupId;
    enforceServiceAuth('overdue:read', params?.groupId ?? effectiveGroupId);

    const duesRef = collection(db, 'dues');
    let q = query(duesRef, where('status', 'in', ['overdue', 'partial']), orderBy('created_at', 'desc'));

    if (effectiveGroupId) {
      q = query(duesRef, where('group_id', '==', effectiveGroupId), where('status', 'in', ['overdue', 'partial']), orderBy('created_at', 'desc'));
    } else if (params?.year) {
      q = query(duesRef, where('year', '==', params.year), where('status', 'in', ['overdue', 'partial']), orderBy('created_at', 'desc'));
    }

    const snap = await getDocs(q);
    const dues = snap.docs.map(toDue);

    // Filter out future upcoming dues that have no payment activity
    const filteredDues = dues.filter(d => {
      if (d.status === 'upcoming') return false;
      return d.amountRemaining > 0;
    });

    // Group by member + year
    const grouped = new Map<string, Due[]>();
    for (const due of filteredDues) {
      const key = `${due.memberId}_${due.year}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(due);
    }

    const result = Array.from(grouped.entries()).map(([key, memberDues]) => {
      const firstDue = memberDues[0];
      const totalRemaining = memberDues.reduce((sum, d) => sum + d.amountRemaining, 0);
      const overdueMonths = memberDues
        .filter(d => d.type === 'monthly' && d.status !== 'paid')
        .map(d => d.monthKey !== undefined ? d.monthKey : -1)
        .filter(idx => idx >= 0)
        .sort((a, b) => a - b);

      return {
        memberId: firstDue.memberId,
        memberName: firstDue.memberName,
        nationalId: firstDue.nationalId,
        groupId: firstDue.groupId,
        groupName: firstDue.groupName,
        year: firstDue.year,
        dues: memberDues,
        totalRemaining,
        overdueMonths: overdueMonths.map(idx => {
          const monthNames = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
          return monthNames[idx] ?? `شهر ${idx + 1}`;
        }),
      };
    });

    return result;
  },

  /**
   * Imports the 20 official members to Firestore.
   * Idempotent - prevents duplicates by checking nationalId or name+group.
   */
  async importOfficialMembers(membersData: Omit<Member, 'id' | 'serial'>[]): Promise<ImportResult> {
    enforceServiceAuth('member:write');
    const result: ImportResult = { imported: 0, skipped: 0, errors: [], details: [] };
    const membersRef = collection(db, 'members');
    
    // Get existing members to check for duplicates
    const existingSnap = await getDocs(membersRef);
    const existingByNationalId = new Map<string, string>();
    const existingByNameGroup = new Map<string, string>();
    
    existingSnap.docs.forEach(doc => {
      const data = doc.data();
      if (data.national_id) {
        existingByNationalId.set(data.national_id, doc.id);
      }
      existingByNameGroup.set(`${data.name}|${data.group_id}`, doc.id);
    });

    // Get current serial counter
    const counterRef = doc(db, 'counters', 'members_serial');
    const counterSnap = await getDoc(counterRef);
    let nextSerial = (counterSnap.exists() ? counterSnap.data().value : 0) + 1;

    const batch = writeBatch(db);
    const now = serverTimestamp();

    for (const memberData of membersData) {
      // Check for duplicates
      const nationalIdKey = memberData.nationalId?.trim() || '';
      const nameGroupKey = `${memberData.name.trim()}|${memberData.groupId}`;
      
      if (nationalIdKey && existingByNationalId.has(nationalIdKey)) {
        result.skipped++;
        result.details.push(`مكرر (رقم الهوية): ${memberData.name} - ${nationalIdKey}`);
        continue;
      }
      if (existingByNameGroup.has(nameGroupKey)) {
        result.skipped++;
        result.details.push(`مكرر (الاسم+المجموعة): ${memberData.name} - ${memberData.groupName}`);
        continue;
      }

      const id = crypto.randomUUID();
      const memberDoc = doc(membersRef, id);
      
      batch.set(memberDoc, {
        serial: nextSerial,
        name: memberData.name.trim(),
        national_id: memberData.nationalId?.trim() || '',
        birth_date: memberData.birthDate?.trim() || '',
        group_id: memberData.groupId,
        group_name: memberData.groupName,
        join_date: memberData.joinDate || new Date().toISOString().split('T')[0],
        member_status: memberData.memberStatus,
        subscription_status: memberData.subscriptionStatus,
        phone: memberData.phone || '',
        created_at: now,
      });

      // Also update member directory
      const dirRef = doc(db, 'member_directory', id);
      batch.set(dirRef, {
        name: memberData.name.trim(),
        group_id: memberData.groupId,
        group_name: memberData.groupName,
        member_status: memberData.memberStatus,
        is_eligible: isEligibleForFund(memberData.birthDate?.trim() || ''),
        updated_at: now,
      });

      existingByNationalId.set(nationalIdKey, id);
      existingByNameGroup.set(nameGroupKey, id);
      result.imported++;
      result.details.push(`تم الاستيراد: ${memberData.name} (الرقم التسلسلي: ${nextSerial})`);
      nextSerial++;
    }

    if (result.imported > 0) {
      // Update counter in batch
      batch.set(counterRef, { value: nextSerial - 1 }, { merge: true });
      await batch.commit();
    }

    return result;
  },

  // ==================== SESSION AUTH (Cookie-based) ====================

  async validateSession(sessionToken: string): Promise<SessionUser | null> {
    try {
      const sessionTokenHash = await hashToken(sessionToken);
      const sessionRef = doc(db, 'sessions', sessionTokenHash);
      const sessionSnap = await getDoc(sessionRef);
      
      if (!sessionSnap.exists()) return null;
      
      const sessionData = sessionSnap.data();
      if (sessionData.revoked_at) return null;
      
      const expiresAt = sessionData.expires_at?.toDate?.();
      if (!expiresAt || expiresAt < new Date()) return null;

      // Load user data
      const userRef = doc(db, 'system_users', sessionData.user_id);
      const userSnap = await getDoc(userRef);
      if (!userSnap.exists()) return null;
      
      const userData = userSnap.data();
      if (userData.status === 'معطل') return null;

      return {
        id: userSnap.id,
        uid: userSnap.id,
        name: userData.name,
        username: userData.username,
        role: userData.role,
        groupId: userData.group_id || null,
        groupName: userData.group_name || '',
        permissions: (userData.permissions ?? []) as PageId[],
        status: userData.status,
        createdAt: userData.created_at?.toDate?.() ?? new Date(),
      };
    } catch (error) {
      console.error('Validate session error:', error);
      return null;
    }
  },

  async logout(sessionToken: string): Promise<void> {
    try {
      const sessionTokenHash = await hashToken(sessionToken);
      const sessionRef = doc(db, 'sessions', sessionTokenHash);
      await updateDoc(sessionRef, { revoked_at: serverTimestamp() });
    } catch (error) {
      console.error('Logout error:', error);
    }
  },

  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const userRef = doc(db, 'system_users', userId);
      const userSnap = await getDoc(userRef);
      if (!userSnap.exists()) return { ok: false, error: 'المستخدم غير موجود' };
      
      const userData = userSnap.data();
      const currentHash = await hashPassword(currentPassword);
      if (userData.password_hash !== currentHash) {
        return { ok: false, error: 'كلمة المرور الحالية غير صحيحة' };
      }

      const newHash = await hashPassword(newPassword);
      await updateDoc(userRef, { password_hash: newHash, updated_at: serverTimestamp() });
      return { ok: true };
    } catch (error) {
      console.error('Change password error:', error);
      return { ok: false, error: 'حدث خطأ أثناء تغيير كلمة المرور' };
    }
  },

  async listAuditLogs(filters?: { limit?: number; orderBy?: 'desc' | 'asc'; startAfter?: any }): Promise<AuditLog[]> {
    enforceServiceAuth('audit_log:read');
    try {
      const logsRef = collection(db, 'audit_logs');
      const q = query(
        logsRef,
        orderBy('timestamp', filters?.orderBy ?? 'desc'),
        limit(filters?.limit ?? 1000)
      );
      const snap = await getDocs(q);
      return snap.docs.map((docSnap) => {
        const data = docSnap.data();
        return {
          id: docSnap.id,
          action: data.action,
          performedByUid: data.performedByUid,
          performedByName: data.performedByName,
          performedByRole: data.performedByRole,
          targetUserId: data.targetUserId,
          targetEntityType: data.targetEntityType,
          targetEntityId: data.targetEntityId,
          details: data.details ?? {},
          timestamp: data.timestamp?.toDate?.() ?? new Date(data.timestamp),
        } as AuditLog;
      });
    } catch (error) {
      console.error('Error listing audit logs:', error);
      return [];
    }
  },

  // ==================== NOTIFICATIONS ====================

  async listNotifications(params?: { 
    recipientUserId: string; 
    limit?: number; 
    unreadOnly?: boolean;
    startAfter?: any;
  }): Promise<Notification[]> {
    try {
      const notificationsRef = collection(db, 'notifications');
      // Query by recipient_user_id + created_at only (avoids composite index for unreadOnly)
      // If unreadOnly is true, we'll filter client-side after fetching
      let q = query(
        notificationsRef, 
        where('recipient_user_id', '==', params?.recipientUserId),
        orderBy('created_at', 'desc'),
        limit(params?.limit ?? 100) // fetch more if filtering client-side
      );
      
      const snap = await getDocs(q);
      let notifications = snap.docs
        .filter((d) => d.data().deleted !== true)
        .map(toNotification);

      // Client-side filter for unreadOnly to avoid composite index requirement
      if (params?.unreadOnly) {
        notifications = notifications.filter(n => !n.read);
        // Re-apply limit after filtering
        if (params?.limit) {
          notifications = notifications.slice(0, params.limit);
        }
      }

      return notifications;
    } catch (error) {
      console.error('Error listing notifications:', error);
      return [];
    }
  },

  async getUnreadNotificationCount(recipientUserId: string): Promise<number> {
    try {
      const notificationsRef = collection(db, 'notifications');
      const q = query(
        notificationsRef,
        where('recipient_user_id', '==', recipientUserId),
        where('read', '==', false)
      );
      const snap = await getDocs(q);
      return snap.docs.filter((d) => d.data().deleted !== true).length;
    } catch (error) {
      console.error('Error getting unread notification count:', error);
      return 0;
    }
  },

  async createNotification(notification: Omit<Notification, 'id' | 'createdAt'>): Promise<Notification> {
    // Rate Limiting: 100 notifications per minute per user (قرار رقم 7)
    const rateLimitOk = await this.checkNotificationRateLimit(notification.recipientUserId);
    if (!rateLimitOk) {
      throw new Error('Rate limit exceeded: Maximum 100 notifications per minute per user');
    }

    const id = crypto.randomUUID();
    const notif: Notification = { ...notification, id, createdAt: new Date() };
    
    // Check for duplicate using dedupeKey
    if (notification.dedupeKey) {
      const existing = await this.checkNotificationDedupe(notification.dedupeKey);
      if (existing) {
        return existing;
      }
    }

    await setDoc(doc(db, 'notifications', id), {
      recipient_user_id: notif.recipientUserId,
      type: notif.type,
      priority: notif.priority,
      title: notif.title,
      description: notif.description,
      entity_type: notif.entityType,
      entity_id: notif.entityId,
      created_at: serverTimestamp(),
      read: notif.read,
      read_at: notif.readAt ? Timestamp.fromDate(notif.readAt) : null,
      dedupe_key: notif.dedupeKey,
      action_url: notif.actionUrl,
      metadata: notif.metadata ?? {},
    });

    // Record this notification for rate limiting
    await this.recordNotificationForRateLimit(notification.recipientUserId);

    return notif;
  },

  async checkNotificationRateLimit(userId: string): Promise<boolean> {
    if (!userId) return true;
    try {
      const now = new Date();
      const minuteKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
      const counterRef = doc(db, 'notification_rate_limits', `${userId}_${minuteKey}`);
      const snap = await getDoc(counterRef);
      const count = snap.exists() ? (snap.data().count || 0) : 0;
      return count < 100; // 100 per minute limit
    } catch (error) {
      console.error('Error checking notification rate limit:', error);
      return true; // Allow on error (fail open)
    }
  },

  async recordNotificationForRateLimit(userId: string): Promise<void> {
    if (!userId) return;
    try {
      const now = new Date();
      const minuteKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
      const counterRef = doc(db, 'notification_rate_limits', `${userId}_${minuteKey}`);
      const snap = await getDoc(counterRef);
      const count = snap.exists() ? (snap.data().count || 0) : 0;
      
      await setDoc(counterRef, {
        user_id: userId,
        minute_key: minuteKey,
        count: count + 1,
        updated_at: serverTimestamp(),
      }, { merge: true });
    } catch (error) {
      console.error('Error recording notification for rate limit:', error);
    }
  },

  async createNotificationsForUsers(
    userIds: string[], 
    notification: Omit<Notification, 'id' | 'createdAt' | 'recipientUserId'>
  ): Promise<Notification[]> {
    const uniqueUserIds = Array.from(new Set(userIds.filter(Boolean)));
    const allowedUserIds: string[] = [];

    // Rate Limiting: Check all users before creating (100/minute/user)
    for (const userId of uniqueUserIds) {
      const rateLimitOk = await this.checkNotificationRateLimit(userId);
      if (!rateLimitOk) {
        console.warn(`Rate limit exceeded for user ${userId}, skipping notification`);
        continue;
      }
      allowedUserIds.push(userId);
    }

    const batch = writeBatch(db);
    const notifications: Notification[] = [];
    const now = new Date();

    for (const userId of allowedUserIds) {
      const id = crypto.randomUUID();
      const notif: Notification = {
        ...notification,
        id,
        recipientUserId: userId,
        createdAt: now,
      };

      // Check dedupe per user BEFORE queueing commit
      if (notification.dedupeKey) {
        const userDedupeKey = `${notification.dedupeKey}_${userId}`;
        const existing = await this.checkNotificationDedupe(userDedupeKey, userId);
        if (existing) {
          continue; // Skip this user, already has this notification
        }
        notif.dedupeKey = userDedupeKey;
      }

      notifications.push(notif);
      batch.set(doc(db, 'notifications', id), {
        recipient_user_id: notif.recipientUserId,
        type: notif.type,
        priority: notif.priority,
        title: notif.title,
        description: notif.description,
        entity_type: notif.entityType,
        entity_id: notif.entityId,
        created_at: serverTimestamp(),
        read: notif.read,
        read_at: notif.readAt ? Timestamp.fromDate(notif.readAt) : null,
        dedupe_key: notif.dedupeKey,
        action_url: notif.actionUrl,
        metadata: notif.metadata ?? {},
      });
    }

    if (notifications.length > 0) {
      await batch.commit();
      // Record rate limit for all created notifications
      await Promise.all(notifications.map(n => this.recordNotificationForRateLimit(n.recipientUserId)));
    }

    return notifications;
  },

  async checkNotificationDedupe(dedupeKey: string, recipientUserId?: string): Promise<Notification | null> {
    if (!dedupeKey) return null;
    const currentUid = activeActor?.id ?? auth.currentUser?.uid;
    const isActorManager = activeActor?.role === 'مدير الصندوق';
    if (!isActorManager && recipientUserId && currentUid && recipientUserId !== currentUid) {
      return null;
    }
    try {
      const notificationsRef = collection(db, 'notifications');
      const q =
        !isActorManager && currentUid
          ? query(
              notificationsRef,
              where('recipient_user_id', '==', currentUid),
              where('dedupe_key', '==', dedupeKey),
              limit(1)
            )
          : query(
              notificationsRef,
              where('dedupe_key', '==', dedupeKey),
              limit(1)
            );
      const snap = await getDocs(q);
      if (snap.empty) return null;
      return toNotification(snap.docs[0]);
    } catch (error) {
      console.warn('Notification dedupe check skipped:', error);
      return null;
    }
  },

  async markNotificationAsRead(notificationId: string, recipientUserId: string): Promise<void> {
    try {
      const notifRef = doc(db, 'notifications', notificationId);
      const snap = await getDoc(notifRef);
      if (!snap.exists()) return;
      
      const data = snap.data();
      if (data.recipient_user_id !== recipientUserId) {
        throw new Error('Unauthorized: Notification belongs to another user');
      }

      await updateDoc(notifRef, {
        read: true,
        read_at: serverTimestamp(),
      });
    } catch (error) {
      console.error('Error marking notification as read:', error);
      throw error;
    }
  },

  async markAllNotificationsAsRead(recipientUserId: string): Promise<void> {
    try {
      const notificationsRef = collection(db, 'notifications');
      const q = query(
        notificationsRef,
        where('recipient_user_id', '==', recipientUserId),
        where('read', '==', false)
      );
      const snap = await getDocs(q);
      
      if (snap.empty) return;

      const batch = writeBatch(db);
      for (const docSnap of snap.docs) {
        batch.update(docSnap.ref, {
          read: true,
          read_at: serverTimestamp(),
        });
      }
      await batch.commit();
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
      throw error;
    }
  },

  async deleteNotification(notificationId: string, recipientUserId: string): Promise<void> {
    try {
      const notifRef = doc(db, 'notifications', notificationId);
      const snap = await getDoc(notifRef);
      if (!snap.exists()) return;
      
      const data = snap.data();
      if (data.recipient_user_id !== recipientUserId) {
        throw new Error('Unauthorized: Notification belongs to another user');
      }

      // Soft delete - mark as deleted instead of actually deleting
      await updateDoc(notifRef, {
        deleted: true,
        deleted_at: serverTimestamp(),
      });
    } catch (error) {
      console.error('Error deleting notification:', error);
      throw error;
    }
  },

  async getFundBalance(): Promise<{ current_balance: number; total_income: number; total_expense: number; net: number }> {
    enforceServiceAuth('cash_transaction:read');
    const txRef = collection(db, 'cash_transactions');
    const snap = await getDocs(query(txRef));
    let totalIncomeH = 0;
    let totalExpenseH = 0;

    for (const docSnap of snap.docs) {
      const data = docSnap.data();
      // Qittat are strictly financially independent from the fund
      if (data.category === 'qitta' || data.source_type === 'qitta') continue;
      const amountH = Number(data.amount_halalas ?? data.amountHalalas ?? 0);
      if (data.direction === 'income') {
        totalIncomeH += amountH;
      } else {
        totalExpenseH += amountH;
      }
    }

    const netH = totalIncomeH - totalExpenseH;
    return {
      current_balance: fromHalalas(netH),
      total_income: fromHalalas(totalIncomeH),
      total_expense: fromHalalas(totalExpenseH),
      net: fromHalalas(netH),
    };
  },

  // Seed 20 default members with a default group (Admin-only explicit action)
  async seedDefaultMembersIfNeeded(): Promise<{ ok: boolean; created?: number; error?: string }> {
    enforceServiceAuth('member:write');
    try {
      const existingMembers = await this.listMembers({});
      if (existingMembers.length > 0) {
        return { ok: true, created: 0 };
      }

      // Create default group first
      const groupId = crypto.randomUUID();
      const now = serverTimestamp();
      
      await setDoc(doc(db, 'groups', groupId), {
        name: 'مجموعة الصندوق',
        description: 'المجموعة الأساسية لأعضاء الصندوق',
        leaderId: null,
        leaderName: '',
        created_at: now,
        status: 'نشط',
      });

      // 20 members from client specification
      const members = [
        'عبدالله بن شاكر الشريف',
        'مازن عبدالله',
        'شاكر عبدالله',
        'خالد عبدالله',
        'فيصل عبدالله',
        'فراس فيصل',
        'هشام بن فيصل',
        'سليمان عبدالله الشريف',
        'سيف سليمان',
        'هيثم بن سيف',
        'جميل سليمان',
        'أيمن سليمان',
        'طارق سليمان',
        'خالد سليمان',
        'طلال سليمان',
        'شرف عبدالله الشريف',
        'عبدالله شرف',
        'عمر بن شرف',
        'مهند شرف',
        'عمار شرف',
      ];

      let created = 0;
      for (let i = 0; i < members.length; i++) {
        try {
          await this.createMember({
            name: members[i],
            nationalId: `AUTO-${Date.now()}-${i}`, // placeholder, manager will update
            birthDate: '1990-01-01', // placeholder
            groupId,
            groupName: 'مجموعة الصندوق',
            memberStatus: 'نشط',
            subscriptionStatus: 'متأخر',
            joinDate: new Date().toISOString().split('T')[0],
          });
          created++;
        } catch (memberError) {
          console.warn(`Failed to create member ${members[i]}:`, memberError);
        }
      }

      return { ok: true, created };
    } catch (error: any) {
      console.error('Error seeding default members:', error);
      return { ok: false, error: error.message || 'فشل إنشاء الأعضاء الافتراضيين' };
    }
  },
};

// Simple password hashing using Web Crypto API (SHA-256)
// In production, use bcrypt or scrypt via Cloud Function
export async function hashPassword(password: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(password + 'supervision-fund-salt-2024');
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function hashToken(token: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(token);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

function getMonthName(monthIdx: number): string {
  const months = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  return months[monthIdx] ?? `شهر ${monthIdx + 1}`;
}