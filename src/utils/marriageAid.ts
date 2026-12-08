import {
  CanonicalMarriageAidStatus,
  CashTransaction,
  Expense,
  MarriageAid,
  MarriageAidDisbursement,
  MarriageAidEligibilityStatus,
  Member,
  PaymentMethod,
  PaymentRecord,
  RepeatMarriageAidPolicy,
} from '../types';
import { fromHalalas, sumEffectivePayments, toHalalas } from './formatters';
import { computeUnifiedFundBalance } from './fundBalance';

export const CANONICAL_MARRIAGE_AID_STATUSES: CanonicalMarriageAidStatus[] = [
  'قيد المراجعة',
  'معتمدة ولم تصرف',
  'صُرفت جزئياً',
  'صُرفت بالكامل',
  'مرفوضة',
  'ملغاة',
];

export const MARRIAGE_AID_ELIGIBILITY_STATUSES: MarriageAidEligibilityStatus[] = [
  'مؤهل',
  'غير مؤهل',
  'يحتاج إلى مراجعة',
];

export const VALID_DISBURSEMENT_METHODS: PaymentMethod[] = ['تحويل بنكي', 'نقدي', 'شيك'];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDateString(value?: string): boolean {
  if (!value || !ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Normalizes legacy and canonical marriage aid statuses into canonical workflow statuses.
 */
export function normalizeMarriageAidStatus(
  status?: string,
  approvedHalalas = 0,
  disbursedHalalas = 0
): CanonicalMarriageAidStatus {
  if (status === 'ملغاة') return 'ملغاة';
  if (status === 'مرفوضة') return 'مرفوضة';
  if (status === 'تم الصرف' || status === 'صُرفت بالكامل') {
    if (approvedHalalas > 0 && disbursedHalalas > 0 && disbursedHalalas < approvedHalalas) {
      return 'صُرفت جزئياً';
    }
    return 'صُرفت بالكامل';
  }
  if (status === 'صُرفت جزئياً') {
    if (approvedHalalas > 0 && disbursedHalalas >= approvedHalalas) {
      return 'صُرفت بالكامل';
    }
    return disbursedHalalas > 0 ? 'صُرفت جزئياً' : 'معتمدة ولم تصرف';
  }
  if (status === 'مستحقة' || status === 'معتمدة ولم تصرف') {
    if (approvedHalalas > 0 && disbursedHalalas >= approvedHalalas) {
      return 'صُرفت بالكامل';
    }
    if (disbursedHalalas > 0) {
      return 'صُرفت جزئياً';
    }
    return 'معتمدة ولم تصرف';
  }
  if (status === 'قيد الانتظار' || status === 'قيد المراجعة') {
    return 'قيد المراجعة';
  }
  return 'قيد المراجعة';
}

export function normalizeMarriageAidEligibility(
  eligibility?: string,
  status?: string
): MarriageAidEligibilityStatus {
  if (
    eligibility === 'مؤهل' ||
    eligibility === 'غير مؤهل' ||
    eligibility === 'يحتاج إلى مراجعة'
  ) {
    return eligibility;
  }
  const canonical = normalizeMarriageAidStatus(status);
  if (
    canonical === 'معتمدة ولم تصرف' ||
    canonical === 'صُرفت جزئياً' ||
    canonical === 'صُرفت بالكامل'
  ) {
    return 'مؤهل';
  }
  return 'يحتاج إلى مراجعة';
}

export interface ComputedMarriageAidAmounts {
  approvedHalalas: number;
  disbursedHalalas: number;
  remainingHalalas: number;
  approvedAmount: number;
  disbursedAmount: number;
  remainingAmount: number;
  canonicalStatus: CanonicalMarriageAidStatus;
  eligibilityStatus: MarriageAidEligibilityStatus;
}

/**
 * Computes exact halala-based amounts and canonical status for a MarriageAid record.
 * If disbursements for this aid are supplied, active non-reversed disbursements reconcile disbursedHalalas.
 */
export function computeMarriageAidAmounts(
  aid: Pick<
    MarriageAid,
    'id' | 'amount' | 'disbursedAmount' | 'remainingAmount' | 'status' | 'eligibilityStatus'
  >,
  allDisbursements?: MarriageAidDisbursement[]
): ComputedMarriageAidAmounts {
  const approvedHalalas = Math.max(0, toHalalas(aid.amount));
  let disbursedHalalas: number;

  const aidDisbursements = allDisbursements
    ? allDisbursements.filter((d) => d.aidId === aid.id)
    : [];

  if (aidDisbursements.length > 0) {
    disbursedHalalas = aidDisbursements
      .filter((d) => d.entryType === 'disbursement' && !d.isReversed)
      .reduce((sum, d) => sum + Math.max(0, d.amountHalalas || toHalalas(d.amount)), 0);
  } else if (aid.disbursedAmount !== undefined && aid.disbursedAmount !== null) {
    disbursedHalalas = Math.max(0, Math.min(approvedHalalas, toHalalas(aid.disbursedAmount)));
  } else if (aid.status === 'تم الصرف' || aid.status === 'صُرفت بالكامل') {
    disbursedHalalas = approvedHalalas;
  } else {
    disbursedHalalas = 0;
  }

  const canonicalStatus = normalizeMarriageAidStatus(
    aid.status,
    approvedHalalas,
    disbursedHalalas
  );
  const remainingHalalas =
    canonicalStatus === 'مرفوضة' || canonicalStatus === 'ملغاة'
      ? 0
      : Math.max(0, approvedHalalas - disbursedHalalas);

  return {
    approvedHalalas,
    disbursedHalalas,
    remainingHalalas,
    approvedAmount: fromHalalas(approvedHalalas),
    disbursedAmount: fromHalalas(disbursedHalalas),
    remainingAmount: fromHalalas(remainingHalalas),
    canonicalStatus,
    eligibilityStatus: normalizeMarriageAidEligibility(aid.eligibilityStatus, aid.status),
  };
}

/**
 * Resolves live member profile data via immutable memberId while preserving snapshot fallback.
 */
export function resolveAidMemberDetails(
  aid: MarriageAid,
  members: Member[]
): {
  member: Member | null;
  memberName: string;
  nationalId: string;
  birthDate: string;
  groupId: string;
  groupName: string;
  memberStatus: string;
  isLinked: boolean;
} {
  const live = members.find((m) => m.id === aid.memberId) ?? null;
  if (live) {
    return {
      member: live,
      memberName: live.name,
      nationalId: live.nationalId,
      birthDate: live.birthDate,
      groupId: live.groupId,
      groupName: live.groupName,
      memberStatus: live.memberStatus,
      isLinked: true,
    };
  }
  return {
    member: null,
    memberName: aid.memberName || 'عضو غير متوفر',
    nationalId: aid.nationalId || '—',
    birthDate: aid.birthDate || '—',
    groupId: aid.groupId || '',
    groupName: aid.groupName || 'غير محدد',
    memberStatus: 'غير معروف',
    isLinked: false,
  };
}

/**
 * Searches existing real database members without creating new members.
 */
export function searchMembersForMarriageAid(
  members: Member[],
  searchQuery: string
): Member[] {
  const q = searchQuery.trim().toLowerCase();
  const sorted = [...members].sort((a, b) => a.serial - b.serial);
  if (!q) return sorted;
  return sorted.filter(
    (m) =>
      m.name.toLowerCase().includes(q) ||
      String(m.nationalId).toLowerCase().includes(q) ||
      String(m.serial).includes(q) ||
      (m.groupName || '').toLowerCase().includes(q) ||
      (m.phone || '').toLowerCase().includes(q)
  );
}

export interface PriorMarriageAidSummary {
  allPriorAids: MarriageAid[];
  activeOrCompletedAids: MarriageAid[];
  hasPriorAid: boolean;
  hasActiveOrCompletedAid: boolean;
  totalApprovedPrior: number;
  totalDisbursedPrior: number;
}

export function getMemberPriorMarriageAids(
  marriageAids: MarriageAid[],
  memberId: string,
  excludeAidId?: string,
  disbursements?: MarriageAidDisbursement[]
): PriorMarriageAidSummary {
  const allPriorAids = marriageAids.filter(
    (a) => a.memberId === memberId && (!excludeAidId || a.id !== excludeAidId)
  );
  const activeOrCompletedAids = allPriorAids.filter((a) => {
    const st = computeMarriageAidAmounts(a, disbursements).canonicalStatus;
    return st !== 'مرفوضة' && st !== 'ملغاة';
  });
  const totalApprovedHalalas = activeOrCompletedAids.reduce(
    (sum, a) => sum + computeMarriageAidAmounts(a, disbursements).approvedHalalas,
    0
  );
  const totalDisbursedHalalas = activeOrCompletedAids.reduce(
    (sum, a) => sum + computeMarriageAidAmounts(a, disbursements).disbursedHalalas,
    0
  );

  return {
    allPriorAids,
    activeOrCompletedAids,
    hasPriorAid: allPriorAids.length > 0,
    hasActiveOrCompletedAid: activeOrCompletedAids.length > 0,
    totalApprovedPrior: fromHalalas(totalApprovedHalalas),
    totalDisbursedPrior: fromHalalas(totalDisbursedHalalas),
  };
}

export interface CreateMarriageAidInput {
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
}

export type MarriageAidValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; error: string };

export function validateCreateMarriageAidInput(
  input: CreateMarriageAidInput,
  members: Member[],
  existingAids: MarriageAid[],
  repeatPolicy: RepeatMarriageAidPolicy = 'require_confirmation',
  disbursements?: MarriageAidDisbursement[]
): MarriageAidValidationResult<{
  member: Member;
  approvedHalalas: number;
  approvedAmount: number;
  requestDate: string;
  approvalDate?: string;
  eligibilityStatus: MarriageAidEligibilityStatus;
  eligibilityNotes: string;
  status: 'قيد المراجعة' | 'معتمدة ولم تصرف';
  notes: string;
  repeatAidAcknowledged: boolean;
  repeatAidJustification: string;
  priorSummary: PriorMarriageAidSummary;
}> {
  const member = members.find((m) => m.id === input.memberId);
  if (!member) {
    return {
      ok: false,
      code: 'MEMBER_NOT_FOUND',
      error: 'يجب اختيار عضو مستفيد مسجل في قاعدة بيانات الأعضاء.',
    };
  }

  const approvedHalalas = toHalalas(input.amount);
  if (!Number.isFinite(input.amount) || approvedHalalas <= 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      error: 'يجب إدخال قيمة معونة صحيحة أكبر من صفر.',
    };
  }

  if (!isValidIsoDateString(input.requestDate)) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      error: 'يرجى إدخال تاريخ طلب/استحقاق صحيح.',
    };
  }

  if (!MARRIAGE_AID_ELIGIBILITY_STATUSES.includes(input.eligibilityStatus)) {
    return {
      ok: false,
      code: 'INVALID_ELIGIBILITY',
      error: 'حالة الأهلية المختارة غير صالحة.',
    };
  }

  if (
    input.initialStage !== 'قيد المراجعة' &&
    input.initialStage !== 'معتمدة ولم تصرف'
  ) {
    return {
      ok: false,
      code: 'INVALID_INITIAL_STAGE',
      error: 'الحالة الابتدائية يجب أن تكون قيد المراجعة أو معتمدة ولم تصرف فقط (الصرف يتم بسند مستقل).',
    };
  }

  if (
    input.initialStage === 'معتمدة ولم تصرف' &&
    input.eligibilityStatus !== 'مؤهل'
  ) {
    return {
      ok: false,
      code: 'ELIGIBILITY_REQUIRED_FOR_APPROVAL',
      error: 'لا يمكن اعتماد المعونة إلا إذا كانت حالة الأهلية "مؤهل".',
    };
  }

  const priorSummary = getMemberPriorMarriageAids(
    existingAids,
    member.id,
    undefined,
    disbursements
  );

  if (priorSummary.hasActiveOrCompletedAid) {
    if (repeatPolicy === 'single_only') {
      return {
        ok: false,
        code: 'REPEAT_AID_BLOCKED',
        error: `العضو "${member.name}" لديه سجل معونة زواج سابق نشط أو مصروف، والسياسة الحالية تمنع التكرار.`,
      };
    }
    if (repeatPolicy === 'require_confirmation') {
      const justification = (input.repeatAidJustification ?? '').trim();
      if (!input.repeatAidAcknowledged || justification.length < 5) {
        return {
          ok: false,
          code: 'REPEAT_AID_CONFIRMATION_REQUIRED',
          error: `العضو "${member.name}" لديه سجل معونة زواج سابق. يجب تأكيد التكرار وإدخال مبرر واضح (5 أحرف على الأقل).`,
        };
      }
    }
  }

  if (
    input.initialStage === 'معتمدة ولم تصرف' &&
    input.approvalDate &&
    !isValidIsoDateString(input.approvalDate)
  ) {
    return {
      ok: false,
      code: 'INVALID_APPROVAL_DATE',
      error: 'يرجى إدخال تاريخ موافقة صحيح.',
    };
  }

  return {
    ok: true,
    data: {
      member,
      approvedHalalas,
      approvedAmount: fromHalalas(approvedHalalas),
      requestDate: input.requestDate,
      approvalDate:
        input.initialStage === 'معتمدة ولم تصرف' ? input.approvalDate : undefined,
      eligibilityStatus: input.eligibilityStatus,
      eligibilityNotes: (input.eligibilityNotes ?? '').trim(),
      status: input.initialStage,
      notes: (input.notes ?? '').trim() || 'مسجلة وفق لائحة معونة الزواج.',
      repeatAidAcknowledged: Boolean(input.repeatAidAcknowledged),
      repeatAidJustification: (input.repeatAidJustification ?? '').trim(),
      priorSummary,
    },
  };
}

export function validateApproveMarriageAid(
  aid: MarriageAid,
  nextEligibility?: MarriageAidEligibilityStatus,
  disbursements?: MarriageAidDisbursement[]
): MarriageAidValidationResult<{
  nextEligibility: MarriageAidEligibilityStatus;
  nextStatus: 'معتمدة ولم تصرف';
}> {
  const computed = computeMarriageAidAmounts(aid, disbursements);
  const effectiveEligibility = nextEligibility ?? computed.eligibilityStatus;

  if (computed.canonicalStatus !== 'قيد المراجعة') {
    return {
      ok: false,
      code: 'INVALID_TRANSITION',
      error: 'يمكن اعتماد الطلبات التي هي "قيد المراجعة" فقط.',
    };
  }

  if (effectiveEligibility !== 'مؤهل') {
    return {
      ok: false,
      code: 'NOT_ELIGIBLE',
      error: 'لا يمكن اعتماد معونة إلا بعد تحديد حالة الأهلية إلى "مؤهل".',
    };
  }

  return {
    ok: true,
    data: {
      nextEligibility: 'مؤهل',
      nextStatus: 'معتمدة ولم تصرف',
    },
  };
}

export function validateRejectMarriageAid(
  aid: MarriageAid,
  reason: string,
  disbursements?: MarriageAidDisbursement[]
): MarriageAidValidationResult<{ reason: string }> {
  const computed = computeMarriageAidAmounts(aid, disbursements);
  const trimmed = reason.trim();
  if (trimmed.length < 3) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      error: 'يرجى إدخال سبب الرفض (3 أحرف على الأقل).',
    };
  }
  if (computed.disbursedHalalas > 0) {
    return {
      ok: false,
      code: 'HAS_DISBURSEMENTS',
      error: 'لا يمكن رفض معونة تم صرف أي مبلغ منها؛ يجب عكس سند الصرف أولاً.',
    };
  }
  if (
    computed.canonicalStatus !== 'قيد المراجعة' &&
    computed.canonicalStatus !== 'معتمدة ولم تصرف'
  ) {
    return {
      ok: false,
      code: 'INVALID_TRANSITION',
      error: 'لا يمكن رفض هذه المعونة في حالتها الحالية.',
    };
  }
  return { ok: true, data: { reason: trimmed } };
}

export function validateCancelMarriageAid(
  aid: MarriageAid,
  reason: string,
  disbursements?: MarriageAidDisbursement[]
): MarriageAidValidationResult<{ reason: string }> {
  const computed = computeMarriageAidAmounts(aid, disbursements);
  const trimmed = reason.trim();
  if (trimmed.length < 3) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      error: 'يرجى إدخال سبب الإلغاء الإداري (3 أحرف على الأقل).',
    };
  }
  if (computed.disbursedHalalas > 0) {
    return {
      ok: false,
      code: 'CANNOT_CANCEL_DISBURSED',
      error: 'لا يمكن إلغاء معونة بعد صرف مبلغ مالي منها. استخدم إجراء "عكس سند الصرف" أولاً لتسوية الصندوق.',
    };
  }
  if (computed.canonicalStatus === 'ملغاة' || computed.canonicalStatus === 'مرفوضة') {
    return {
      ok: false,
      code: 'ALREADY_CLOSED',
      error: 'المعونة ملغاة أو مرفوضة بالفعل.',
    };
  }
  return { ok: true, data: { reason: trimmed } };
}

export interface EditMarriageAidInput {
  amount: number;
  requestDate: string;
  eligibilityStatus: MarriageAidEligibilityStatus;
  eligibilityNotes?: string;
  notes?: string;
}

export function validateEditMarriageAid(
  aid: MarriageAid,
  input: EditMarriageAidInput,
  disbursements?: MarriageAidDisbursement[]
): MarriageAidValidationResult<{
  approvedHalalas: number;
  approvedAmount: number;
  remainingHalalas: number;
  remainingAmount: number;
  requestDate: string;
  eligibilityStatus: MarriageAidEligibilityStatus;
  eligibilityNotes: string;
  notes: string;
  nextStatus: CanonicalMarriageAidStatus;
}> {
  const computed = computeMarriageAidAmounts(aid, disbursements);
  if (computed.canonicalStatus === 'ملغاة' || computed.canonicalStatus === 'مرفوضة') {
    return {
      ok: false,
      code: 'IMMUTABLE_CLOSED_AID',
      error: 'لا يمكن تعديل معونة مرفوضة أو ملغاة.',
    };
  }

  const nextApprovedHalalas = toHalalas(input.amount);
  if (!Number.isFinite(input.amount) || nextApprovedHalalas <= 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      error: 'قيمة المعونة يجب أن تكون أكبر من صفر.',
    };
  }

  if (nextApprovedHalalas < computed.disbursedHalalas) {
    return {
      ok: false,
      code: 'AMOUNT_BELOW_DISBURSED',
      error: `لا يمكن تخفيض قيمة المعونة عن المبلغ المصروف فعلياً (${fromHalalas(computed.disbursedHalalas)}).`,
    };
  }

  if (!isValidIsoDateString(input.requestDate)) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      error: 'يرجى إدخال تاريخ طلب صحيح.',
    };
  }

  if (
    computed.disbursedHalalas > 0 &&
    input.eligibilityStatus !== 'مؤهل'
  ) {
    return {
      ok: false,
      code: 'ELIGIBILITY_LOCKED_AFTER_DISBURSEMENT',
      error: 'لا يمكن تغيير الأهلية إلى غير مؤهل بعد تسجيل صرف مالي فعلي.',
    };
  }

  let nextStatus = computed.canonicalStatus;
  if (computed.disbursedHalalas > 0) {
    nextStatus =
      nextApprovedHalalas === computed.disbursedHalalas
        ? 'صُرفت بالكامل'
        : 'صُرفت جزئياً';
  } else if (
    computed.canonicalStatus === 'معتمدة ولم تصرف' &&
    input.eligibilityStatus !== 'مؤهل'
  ) {
    nextStatus = 'قيد المراجعة';
  }

  const nextRemainingHalalas = Math.max(0, nextApprovedHalalas - computed.disbursedHalalas);

  return {
    ok: true,
    data: {
      approvedHalalas: nextApprovedHalalas,
      approvedAmount: fromHalalas(nextApprovedHalalas),
      remainingHalalas: nextRemainingHalalas,
      remainingAmount: fromHalalas(nextRemainingHalalas),
      requestDate: input.requestDate,
      eligibilityStatus: input.eligibilityStatus,
      eligibilityNotes: (input.eligibilityNotes ?? '').trim(),
      notes: (input.notes ?? '').trim() || 'مسجلة وفق لائحة معونة الزواج.',
      nextStatus,
    },
  };
}

export interface DisbursementInput {
  amount: number;
  disbursementDate: string;
  paymentMethod: PaymentMethod;
  referenceNumber?: string;
  notes?: string;
  idempotencyKey?: string;
}

export function planMarriageAidDisbursement(
  aid: MarriageAid,
  input: DisbursementInput,
  disbursements?: MarriageAidDisbursement[],
  currentFundBalanceHalalas?: number
): MarriageAidValidationResult<{
  disbursementHalalas: number;
  disbursementAmount: number;
  nextDisbursedHalalas: number;
  nextDisbursedAmount: number;
  nextRemainingHalalas: number;
  nextRemainingAmount: number;
  nextStatus: 'صُرفت جزئياً' | 'صُرفت بالكامل';
  disbursementDate: string;
  paymentMethod: PaymentMethod;
  referenceNumber: string;
  notes: string;
  exceedsFundBalance: boolean;
}> {
  const computed = computeMarriageAidAmounts(aid, disbursements);

  if (
    computed.canonicalStatus !== 'معتمدة ولم تصرف' &&
    computed.canonicalStatus !== 'صُرفت جزئياً'
  ) {
    return {
      ok: false,
      code: 'STATUS_NOT_PAYABLE',
      error:
        computed.canonicalStatus === 'قيد المراجعة'
          ? 'يجب اعتماد المعونة أولاً قبل تسجيل أي صرف فعلي.'
          : computed.canonicalStatus === 'صُرفت بالكامل'
            ? 'هذه المعونة مصروفة بالكامل مسبقاً.'
            : 'لا يمكن صرف معونة مرفوضة أو ملغاة.',
    };
  }

  if (computed.eligibilityStatus !== 'مؤهل') {
    return {
      ok: false,
      code: 'NOT_ELIGIBLE',
      error: 'لا يمكن الصرف لأن حالة الأهلية ليست "مؤهل".',
    };
  }

  const disbursementHalalas = toHalalas(input.amount);
  if (!Number.isFinite(input.amount) || disbursementHalalas <= 0) {
    return {
      ok: false,
      code: 'INVALID_DISBURSEMENT_AMOUNT',
      error: 'يجب إدخال مبلغ صرف أكبر من صفر.',
    };
  }

  if (disbursementHalalas > computed.remainingHalalas) {
    return {
      ok: false,
      code: 'OVER_DISBURSEMENT',
      error: `مبلغ الصرف (${fromHalalas(disbursementHalalas)}) يتجاوز المتبقي المستحق (${computed.remainingAmount}).`,
    };
  }

  if (!isValidIsoDateString(input.disbursementDate)) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      error: 'يرجى إدخال تاريخ صرف فعلي صحيح.',
    };
  }

  if (!VALID_DISBURSEMENT_METHODS.includes(input.paymentMethod)) {
    return {
      ok: false,
      code: 'INVALID_PAYMENT_METHOD',
      error: 'طريقة الصرف المختارة غير صالحة.',
    };
  }

  if (
    currentFundBalanceHalalas !== undefined &&
    disbursementHalalas > currentFundBalanceHalalas
  ) {
    const availableSar = fromHalalas(currentFundBalanceHalalas);
    const requestedSar = fromHalalas(disbursementHalalas);
    const deficitSar = fromHalalas(
      disbursementHalalas - Math.max(0, currentFundBalanceHalalas)
    );
    return {
      ok: false,
      code: 'INSUFFICIENT_FUND_BALANCE',
      error:
        currentFundBalanceHalalas <= 0
          ? `رصيد الصندوق الحالي (${availableSar} ر.س) غير كافٍ لصرف مبلغ ${requestedSar} ر.س.`
          : `رصيد الصندوق الحالي (${availableSar} ر.س) أقل من مبلغ الصرف المطلوب (${requestedSar} ر.س) بعجز قدره ${deficitSar} ر.س. لا يمكن تسجيل الصرف.`,
    };
  }

  const nextDisbursedHalalas = computed.disbursedHalalas + disbursementHalalas;
  const nextRemainingHalalas = Math.max(0, computed.approvedHalalas - nextDisbursedHalalas);
  const nextStatus: 'صُرفت جزئياً' | 'صُرفت بالكامل' =
    nextRemainingHalalas === 0 ? 'صُرفت بالكامل' : 'صُرفت جزئياً';

  return {
    ok: true,
    data: {
      disbursementHalalas,
      disbursementAmount: fromHalalas(disbursementHalalas),
      nextDisbursedHalalas,
      nextDisbursedAmount: fromHalalas(nextDisbursedHalalas),
      nextRemainingHalalas,
      nextRemainingAmount: fromHalalas(nextRemainingHalalas),
      nextStatus,
      disbursementDate: input.disbursementDate,
      paymentMethod: input.paymentMethod,
      referenceNumber: (input.referenceNumber ?? '').trim(),
      notes: (input.notes ?? '').trim(),
      exceedsFundBalance: false,
    },
  };
}

export function planMarriageAidDisbursementReversal(
  aid: MarriageAid,
  disbursement: MarriageAidDisbursement,
  reason: string,
  allDisbursements?: MarriageAidDisbursement[]
): MarriageAidValidationResult<{
  reason: string;
  reversedAmountHalalas: number;
  nextDisbursedHalalas: number;
  nextDisbursedAmount: number;
  nextRemainingHalalas: number;
  nextRemainingAmount: number;
  nextStatus: 'معتمدة ولم تصرف' | 'صُرفت جزئياً';
  nextLastDisbursementDate: string;
}> {
  if (disbursement.aidId !== aid.id) {
    return {
      ok: false,
      code: 'AID_MISMATCH',
      error: 'سند الصرف لا يرتبط بهذه المعونة.',
    };
  }
  if (disbursement.entryType !== 'disbursement') {
    return {
      ok: false,
      code: 'INVALID_ENTRY_TYPE',
      error: 'لا يمكن عكس قيد عكسي.',
    };
  }
  if (disbursement.isReversed) {
    return {
      ok: false,
      code: 'ALREADY_REVERSED',
      error: 'تم عكس سند الصرف هذا مسبقاً.',
    };
  }
  const trimmed = reason.trim();
  if (trimmed.length < 3) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      error: 'يجب توثيق سبب عكس الصرف (3 أحرف على الأقل).',
    };
  }

  const computed = computeMarriageAidAmounts(aid, allDisbursements);
  const reversedAmountHalalas = Math.max(
    0,
    disbursement.amountHalalas || toHalalas(disbursement.amount)
  );
  const nextDisbursedHalalas = Math.max(0, computed.disbursedHalalas - reversedAmountHalalas);
  const nextRemainingHalalas = Math.max(0, computed.approvedHalalas - nextDisbursedHalalas);
  const nextStatus: 'معتمدة ولم تصرف' | 'صُرفت جزئياً' =
    nextDisbursedHalalas === 0 ? 'معتمدة ولم تصرف' : 'صُرفت جزئياً';

  const remainingActiveDates = (allDisbursements ?? [])
    .filter(
      (d) =>
        d.aidId === aid.id &&
        d.id !== disbursement.id &&
        d.entryType === 'disbursement' &&
        !d.isReversed
    )
    .map((d) => d.disbursementDate)
    .filter(Boolean)
    .sort((a, b) => b.localeCompare(a));

  return {
    ok: true,
    data: {
      reason: trimmed,
      reversedAmountHalalas,
      nextDisbursedHalalas,
      nextDisbursedAmount: fromHalalas(nextDisbursedHalalas),
      nextRemainingHalalas,
      nextRemainingAmount: fromHalalas(nextRemainingHalalas),
      nextStatus,
      nextLastDisbursementDate:
        nextDisbursedHalalas === 0 ? '—' : remainingActiveDates[0] ?? '—',
    },
  };
}

export interface MarriageAidPortfolioSummary {
  totalRequests: number;
  pendingReviewCount: number;
  approvedUndisbursedCount: number;
  partiallyDisbursedCount: number;
  fullyDisbursedCount: number;
  rejectedCount: number;
  cancelledCount: number;
  totalApprovedAmount: number;
  totalDisbursedAmount: number;
  totalRemainingAmount: number;
  totalApprovedHalalas: number;
  totalDisbursedHalalas: number;
  totalRemainingHalalas: number;
}

export function computeMarriageAidPortfolioSummary(
  aids: MarriageAid[],
  disbursements?: MarriageAidDisbursement[]
): MarriageAidPortfolioSummary {
  let pendingReviewCount = 0;
  let approvedUndisbursedCount = 0;
  let partiallyDisbursedCount = 0;
  let fullyDisbursedCount = 0;
  let rejectedCount = 0;
  let cancelledCount = 0;
  let totalApprovedHalalas = 0;
  let totalDisbursedHalalas = 0;
  let totalRemainingHalalas = 0;

  for (const aid of aids) {
    const c = computeMarriageAidAmounts(aid, disbursements);
    switch (c.canonicalStatus) {
      case 'قيد المراجعة':
        pendingReviewCount += 1;
        break;
      case 'معتمدة ولم تصرف':
        approvedUndisbursedCount += 1;
        break;
      case 'صُرفت جزئياً':
        partiallyDisbursedCount += 1;
        break;
      case 'صُرفت بالكامل':
        fullyDisbursedCount += 1;
        break;
      case 'مرفوضة':
        rejectedCount += 1;
        break;
      case 'ملغاة':
        cancelledCount += 1;
        break;
    }

    if (c.canonicalStatus !== 'مرفوضة' && c.canonicalStatus !== 'ملغاة') {
      totalApprovedHalalas += c.approvedHalalas;
      totalDisbursedHalalas += c.disbursedHalalas;
      totalRemainingHalalas += c.remainingHalalas;
    }
  }

  return {
    totalRequests: aids.length,
    pendingReviewCount,
    approvedUndisbursedCount,
    partiallyDisbursedCount,
    fullyDisbursedCount,
    rejectedCount,
    cancelledCount,
    totalApprovedAmount: fromHalalas(totalApprovedHalalas),
    totalDisbursedAmount: fromHalalas(totalDisbursedHalalas),
    totalRemainingAmount: fromHalalas(totalRemainingHalalas),
    totalApprovedHalalas,
    totalDisbursedHalalas,
    totalRemainingHalalas,
  };
}

/**
 * Computes net cash outflow for marriage_aid from cash_transactions (single source of truth).
 * Only actual disbursements (direction: 'expense') and reversals (direction: 'income') affect cash.
 * Undisbursed, pending, rejected, and cancelled aids have zero cash transactions and zero impact.
 */
export function computeNetMarriageAidCashOutflowHalalas(
  cashTransactions: CashTransaction[],
  options?: { year?: number; fromDate?: string; toDate?: string }
): number {
  let netHalalas = 0;
  for (const tx of cashTransactions) {
    if (tx.category !== 'marriage_aid') continue;
    if (options?.year !== undefined && tx.year !== options.year) continue;
    if (options?.fromDate && tx.date < options.fromDate) continue;
    if (options?.toDate && tx.date > options.toDate) continue;
    const halalas = tx.amountHalalas ?? toHalalas(tx.amount);
    if (tx.direction === 'expense') {
      netHalalas += halalas;
    } else if (tx.direction === 'income') {
      netHalalas -= halalas;
    }
  }
  return Math.max(0, netHalalas);
}

/**
 * Computes net general expense cash outflow (handles any expense reversal cleanly).
 */
export function computeNetGeneralExpensesCashOutflowHalalas(
  cashTransactions: CashTransaction[],
  options?: { year?: number; fromDate?: string; toDate?: string }
): number {
  let netHalalas = 0;
  for (const tx of cashTransactions) {
    if (tx.category !== 'general_expense') continue;
    if (options?.year !== undefined && tx.year !== options.year) continue;
    if (options?.fromDate && tx.date < options.fromDate) continue;
    if (options?.toDate && tx.date > options.toDate) continue;
    const halalas = tx.amountHalalas ?? toHalalas(tx.amount);
    if (tx.direction === 'expense') {
      netHalalas += halalas;
    } else if (tx.direction === 'income') {
      netHalalas -= halalas;
    }
  }
  return Math.max(0, netHalalas);
}

/**
 * Single source of truth for current available fund cash liquidity (halalas & SAR).
 * Delegates directly to computeUnifiedFundBalance so Dashboard, Expenses, Marriage Aid, and Cash Ledger match 100%.
 */
export function computeFundLiquidityHalalas(
  payments: PaymentRecord[],
  expenses: Expense[],
  cashTransactions: CashTransaction[],
  options?: {
    marriageAids?: MarriageAid[];
    marriageAidDisbursements?: MarriageAidDisbursement[];
    openingBalanceHalalas?: number;
  }
): {
  totalPaymentsHalalas: number;
  effectiveGeneralExpensesHalalas: number;
  marriageCashOutflowHalalas: number;
  netBalanceHalalas: number;
  netBalance: number;
} {
  const unified = computeUnifiedFundBalance({
    payments,
    expenses,
    cashTransactions,
    marriageAids: options?.marriageAids,
    marriageAidDisbursements: options?.marriageAidDisbursements,
    openingBalanceHalalas: options?.openingBalanceHalalas,
  });

  return {
    totalPaymentsHalalas: unified.totalPaymentsHalalas,
    effectiveGeneralExpensesHalalas: unified.totalActiveExpensesHalalas,
    marriageCashOutflowHalalas: unified.totalMarriageAidDisbursedHalalas,
    netBalanceHalalas: unified.currentBalanceHalalas,
    netBalance: unified.currentBalance,
  };
}

export function buildMarriageAidStatusBadgeTone(
  status: CanonicalMarriageAidStatus
): 'success' | 'info' | 'warning' | 'danger' | 'neutral' {
  switch (status) {
    case 'صُرفت بالكامل':
      return 'success';
    case 'صُرفت جزئياً':
      return 'warning';
    case 'معتمدة ولم تصرف':
      return 'info';
    case 'قيد المراجعة':
      return 'neutral';
    case 'مرفوضة':
    case 'ملغاة':
      return 'danger';
  }
}

export function buildEligibilityBadgeTone(
  eligibility: MarriageAidEligibilityStatus
): 'success' | 'danger' | 'warning' {
  switch (eligibility) {
    case 'مؤهل':
      return 'success';
    case 'غير مؤهل':
      return 'danger';
    case 'يحتاج إلى مراجعة':
      return 'warning';
  }
}
