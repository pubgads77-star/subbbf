import React, { useMemo, useState } from 'react';
import {
  Plus,
  HeartHandshake,
  CheckCircle2,
  Clock,
  Eye,
  Search,
  Info,
  X,
  AlertTriangle,
  Banknote,
  Pencil,
  Ban,
  RotateCcw,
  ShieldCheck,
  XCircle,
  Wallet,
  FileText,
} from 'lucide-react';
import {
  CanonicalMarriageAidStatus,
  CashTransaction,
  FundSettings,
  MarriageAid,
  MarriageAidDisbursement,
  MarriageAidEligibilityStatus,
  Member,
  PaymentMethod,
  PaymentRecord,
  Expense,
  SystemUser,
} from '../types';
import { EmptyState, Modal, PageHeader, StatCard, StatusIndicator } from '../components/ui/SharedUI';
import {
  formatCurrency,
  fromHalalas,
  getTodayIsoDate,
  toHalalas,
} from '../utils/formatters';
import {
  CANONICAL_MARRIAGE_AID_STATUSES,
  MARRIAGE_AID_ELIGIBILITY_STATUSES,
  VALID_DISBURSEMENT_METHODS,
  buildEligibilityBadgeTone,
  buildMarriageAidStatusBadgeTone,
  computeFundLiquidityHalalas,
  computeMarriageAidAmounts,
  computeMarriageAidPortfolioSummary,
  getMemberPriorMarriageAids,
  resolveAidMemberDetails,
  searchMembersForMarriageAid,
  validateCancelMarriageAid,
  validateCreateMarriageAidInput,
  validateEditMarriageAid,
  validateRejectMarriageAid,
  planMarriageAidDisbursement,
  planMarriageAidDisbursementReversal,
} from '../utils/marriageAid';
import { CreateMarriageAidInput, DisbursementInput } from '../utils/marriageAid';
import { isFundManager as checkIsFundManager } from '../services/rbac';

export function MarriageAidPage({
  marriageAids,
  marriageAidDisbursements,
  members,
  payments,
  expenses,
  cashTransactions,
  settings,
  currentUser,
  onCreateMarriageAid,
  onReviewMarriageAid,
  onDisburseMarriageAid,
  onReverseMarriageAidDisbursement,
  onSelectMember,
  onNotify,
}: {
  marriageAids: MarriageAid[];
  marriageAidDisbursements: MarriageAidDisbursement[];
  members: Member[];
  payments: PaymentRecord[];
  expenses: Expense[];
  cashTransactions: CashTransaction[];
  settings: FundSettings;
  currentUser: SystemUser;
  onCreateMarriageAid: (
    input: CreateMarriageAidInput
  ) => Promise<{ ok: boolean; aid?: MarriageAid; error?: string; code?: string }>;
  onReviewMarriageAid: (params: {
    aidId: string;
    action: 'approve' | 'reject' | 'cancel' | 'edit';
    eligibilityStatus?: MarriageAidEligibilityStatus;
    eligibilityNotes?: string;
    amount?: number;
    requestDate?: string;
    notes?: string;
    reason?: string;
  }) => Promise<{ ok: boolean; aid?: MarriageAid; error?: string }>;
  onDisburseMarriageAid: (
    aidId: string,
    input: DisbursementInput
  ) => Promise<{ ok: boolean; aid?: MarriageAid; disbursement?: MarriageAidDisbursement; error?: string; code?: string }>;
  onReverseMarriageAidDisbursement: (params: {
    aidId: string;
    disbursementId: string;
    reason: string;
    idempotencyKey?: string;
  }) => Promise<{ ok: boolean; aid?: MarriageAid; error?: string }>;
  onSelectMember: (memberId: string) => void;
  onNotify?: (message: string, type?: 'success' | 'info' | 'warning' | 'error') => void;
}) {
  const isFundManager = checkIsFundManager(currentUser);
  const repeatPolicy = settings.repeatMarriageAidPolicy ?? 'require_confirmation';
  const currency = settings.currency || 'ر.س';

  // Filters
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | CanonicalMarriageAidStatus | 'closed'>('all');
  const [eligibilityFilter, setEligibilityFilter] = useState<'all' | MarriageAidEligibilityStatus>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // Create Modal state
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [memberSearch, setMemberSearch] = useState('');
  const [selectedMemberId, setSelectedMemberId] = useState('');
  const [createAmount, setCreateAmount] = useState<number>(5000);
  const [createRequestDate, setCreateRequestDate] = useState(getTodayIsoDate());
  const [createApprovalDate, setCreateApprovalDate] = useState(getTodayIsoDate());
  const [createEligibility, setCreateEligibility] =
    useState<MarriageAidEligibilityStatus>('مؤهل');
  const [createEligibilityNotes, setCreateEligibilityNotes] = useState('');
  const [createInitialStage, setCreateInitialStage] = useState<'قيد المراجعة' | 'معتمدة ولم تصرف'>('قيد المراجعة');
  const [createNotes, setCreateNotes] = useState('');
  const [repeatAidAcknowledged, setRepeatAidAcknowledged] = useState(false);
  const [repeatAidJustification, setRepeatAidJustification] = useState('');
  const [createIdempotencyKey, setCreateIdempotencyKey] = useState('');
  const [createError, setCreateError] = useState('');
  const [isCreating, setIsCreating] = useState(false);

  // Details & Ledger Modal
  const [detailAidId, setDetailAidId] = useState<string | null>(null);

  // Disbursement Modal
  const [disburseAidId, setDisburseAidId] = useState<string | null>(null);
  const [disbAmount, setDisbAmount] = useState<number>(0);
  const [disbDate, setDisbDate] = useState(getTodayIsoDate());
  const [disbMethod, setDisbMethod] = useState<PaymentMethod>('تحويل بنكي');
  const [disbReference, setDisbReference] = useState('');
  const [disbNotes, setDisbNotes] = useState('');
  const [disbIdempotencyKey, setDisbIdempotencyKey] = useState('');
  const [disbError, setDisbError] = useState('');
  const [isDisbursing, setIsDisbursing] = useState(false);

  // Edit / Review Modal
  const [editAidId, setEditAidId] = useState<string | null>(null);
  const [editAmount, setEditAmount] = useState<number>(0);
  const [editRequestDate, setEditRequestDate] = useState('');
  const [editEligibility, setEditEligibility] =
    useState<MarriageAidEligibilityStatus>('مؤهل');
  const [editEligibilityNotes, setEditEligibilityNotes] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editError, setEditError] = useState('');
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // Reject / Cancel Modal
  const [reasonModal, setReasonModal] = useState<{
    mode: 'reject' | 'cancel';
    aidId: string;
  } | null>(null);
  const [actionReason, setActionReason] = useState('');
  const [reasonError, setReasonError] = useState('');
  const [isSubmittingReason, setIsSubmittingReason] = useState(false);
  const [approvingAidId, setApprovingAidId] = useState<string | null>(null);

  // Disbursement Reversal Modal
  const [reverseTarget, setReverseTarget] = useState<{
    aidId: string;
    disbursement: MarriageAidDisbursement;
  } | null>(null);
  const [reversalReason, setReversalReason] = useState('');
  const [reversalError, setReversalError] = useState('');
  const [isReversing, setIsReversing] = useState(false);

  // Available Fund Balance (single source of truth across payments, general expenses, and marriage aid cash outflows)
  const fundLiquidity = useMemo(() => {
    const res = computeFundLiquidityHalalas(payments, expenses, cashTransactions, {
      marriageAids,
      marriageAidDisbursements,
    });
    return {
      ...res,
      netBalanceH: res.netBalanceHalalas,
    };
  }, [payments, expenses, cashTransactions, marriageAids, marriageAidDisbursements]);

  // Enrich aids with live member resolution & computed halala totals
  const enrichedAids = useMemo(() => {
    return marriageAids.map((aid) => {
      const memberInfo = resolveAidMemberDetails(aid, members);
      const computed = computeMarriageAidAmounts(aid, marriageAidDisbursements);
      const disbursements = marriageAidDisbursements.filter((d) => d.aidId === aid.id);
      return {
        aid,
        memberInfo,
        computed,
        disbursements,
      };
    });
  }, [marriageAids, members, marriageAidDisbursements]);

  const baseFilteredAids = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedAids.filter(({ aid, memberInfo, computed }) => {
      const matchSearch =
        !q ||
        memberInfo.memberName.toLowerCase().includes(q) ||
        memberInfo.nationalId.toLowerCase().includes(q) ||
        (aid.requestNumber || '').toLowerCase().includes(q) ||
        (memberInfo.member ? String(memberInfo.member.serial).includes(q) : false) ||
        memberInfo.groupName.toLowerCase().includes(q);
      const matchEligibility =
        eligibilityFilter === 'all' || computed.eligibilityStatus === eligibilityFilter;
      const matchFrom = !fromDate || (aid.dueDate && aid.dueDate >= fromDate);
      const matchTo = !toDate || (aid.dueDate && aid.dueDate <= toDate);
      return matchSearch && matchEligibility && matchFrom && matchTo;
    });
  }, [enrichedAids, search, eligibilityFilter, fromDate, toDate]);

  const filteredAids = useMemo(() => {
    if (statusFilter === 'all') return baseFilteredAids;
    if (statusFilter === 'closed') {
      return baseFilteredAids.filter(
        ({ computed }) =>
          computed.canonicalStatus === 'مرفوضة' || computed.canonicalStatus === 'ملغاة'
      );
    }
    return baseFilteredAids.filter(({ computed }) => computed.canonicalStatus === statusFilter);
  }, [baseFilteredAids, statusFilter]);

  const breakdownSummary = useMemo(
    () =>
      computeMarriageAidPortfolioSummary(
        baseFilteredAids.map((x) => x.aid),
        marriageAidDisbursements
      ),
    [baseFilteredAids, marriageAidDisbursements]
  );

  const portfolioSummary = useMemo(
    () =>
      computeMarriageAidPortfolioSummary(
        filteredAids.map((x) => x.aid),
        marriageAidDisbursements
      ),
    [filteredAids, marriageAidDisbursements]
  );

  // Member picker candidates & prior aid history
  const candidateMembers = useMemo(
    () => searchMembersForMarriageAid(members, memberSearch),
    [members, memberSearch]
  );
  const selectedMember = useMemo(
    () => members.find((m) => m.id === selectedMemberId) ?? null,
    [members, selectedMemberId]
  );
  const selectedMemberPriorSummary = useMemo(
    () =>
      selectedMember
        ? getMemberPriorMarriageAids(
            marriageAids,
            selectedMember.id,
            undefined,
            marriageAidDisbursements
          )
        : null,
    [selectedMember, marriageAids, marriageAidDisbursements]
  );

  const detailEntry = useMemo(
    () => enrichedAids.find((x) => x.aid.id === detailAidId) ?? null,
    [enrichedAids, detailAidId]
  );
  const disburseEntry = useMemo(
    () => enrichedAids.find((x) => x.aid.id === disburseAidId) ?? null,
    [enrichedAids, disburseAidId]
  );
  const editEntry = useMemo(
    () => enrichedAids.find((x) => x.aid.id === editAidId) ?? null,
    [enrichedAids, editAidId]
  );
  const reasonEntry = useMemo(
    () => (reasonModal ? enrichedAids.find((x) => x.aid.id === reasonModal.aidId) ?? null : null),
    [enrichedAids, reasonModal]
  );

  if (!isFundManager) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center space-y-2">
        <AlertTriangle className="w-8 h-8 text-[#DC5555] mx-auto" />
        <h2 className="text-base font-bold text-[#172B45]">غير مصرح بالوصول إلى قسم معونة الزواج</h2>
        <p className="text-xs text-[#5A687A]">
          صلاحية إدارة وعرض معونات الزواج محصورة بمدير الصندوق فقط وفق سياسة الصلاحيات المعتمدة.
        </p>
      </div>
    );
  }

  const openCreateModal = () => {
    setMemberSearch('');
    setSelectedMemberId('');
    setCreateAmount(5000);
    setCreateRequestDate(getTodayIsoDate());
    setCreateApprovalDate(getTodayIsoDate());
    setCreateEligibility('مؤهل');
    setCreateEligibilityNotes('');
    setCreateInitialStage('قيد المراجعة');
    setCreateNotes('');
    setRepeatAidAcknowledged(false);
    setRepeatAidJustification('');
    setCreateIdempotencyKey(`ma_create_${crypto.randomUUID()}`);
    setCreateError('');
    setCreateModalOpen(true);
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isCreating) return;
    setCreateError('');

    const input: CreateMarriageAidInput = {
      memberId: selectedMemberId,
      amount: createAmount,
      requestDate: createRequestDate,
      approvalDate: createInitialStage === 'معتمدة ولم تصرف' ? createApprovalDate : undefined,
      eligibilityStatus: createEligibility,
      eligibilityNotes: createEligibilityNotes,
      initialStage: createInitialStage,
      notes: createNotes,
      repeatAidAcknowledged,
      repeatAidJustification,
      idempotencyKey: createIdempotencyKey,
    };

    const preCheck = validateCreateMarriageAidInput(
      input,
      members,
      marriageAids,
      repeatPolicy,
      marriageAidDisbursements
    );
    if (!preCheck.ok) {
      setCreateError(preCheck.error);
      return;
    }

    setIsCreating(true);
    try {
      const res = await onCreateMarriageAid(input);
      if (res.ok) {
        setCreateModalOpen(false);
      } else {
        setCreateError(res.error || 'تعذر تسجيل معونة الزواج.');
      }
    } finally {
      setIsCreating(false);
    }
  };

  const openDisburseModal = (aidId: string) => {
    const entry = enrichedAids.find((x) => x.aid.id === aidId);
    if (!entry) return;
    setDisburseAidId(aidId);
    setDisbAmount(entry.computed.remainingAmount);
    setDisbDate(getTodayIsoDate());
    setDisbMethod('تحويل بنكي');
    setDisbReference('');
    setDisbNotes('');
    setDisbIdempotencyKey(`ma_disb_${aidId}_${crypto.randomUUID()}`);
    setDisbError('');

    if (fundLiquidity.netBalanceH < entry.computed.remainingHalalas) {
      onNotify?.(
        `تنبيه سيولة: رصيد الصندوق المتاح حالياً (${formatCurrency(fundLiquidity.netBalance, currency)}) أقل من المتبقي المستحق للصرف (${formatCurrency(entry.computed.remainingAmount, currency)}).`,
        'warning'
      );
    }
  };

  const handleDisburseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!disburseEntry || isDisbursing) return;
    setDisbError('');

    const input: DisbursementInput = {
      amount: disbAmount,
      disbursementDate: disbDate,
      paymentMethod: disbMethod,
      referenceNumber: disbReference,
      notes: disbNotes,
      idempotencyKey: disbIdempotencyKey,
    };

    const plan = planMarriageAidDisbursement(
      disburseEntry.aid,
      input,
      marriageAidDisbursements,
      fundLiquidity.netBalanceH
    );
    if (!plan.ok) {
      setDisbError(plan.error);
      onNotify?.(
        plan.error,
        plan.code === 'INSUFFICIENT_FUND_BALANCE' ? 'error' : 'warning'
      );
      return;
    }

    setIsDisbursing(true);
    try {
      const res = await onDisburseMarriageAid(disburseEntry.aid.id, input);
      if (res.ok) {
        setDisburseAidId(null);
      } else {
        setDisbError(res.error || 'فشل تسجيل سند الصرف.');
      }
    } finally {
      setIsDisbursing(false);
    }
  };

  const openEditModal = (aidId: string) => {
    const entry = enrichedAids.find((x) => x.aid.id === aidId);
    if (!entry) return;
    setEditAidId(aidId);
    setEditAmount(entry.computed.approvedAmount);
    setEditRequestDate(entry.aid.dueDate);
    setEditEligibility(entry.computed.eligibilityStatus);
    setEditEligibilityNotes(entry.aid.eligibilityNotes || '');
    setEditNotes(entry.aid.notes || '');
    setEditError('');
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editEntry || isSavingEdit) return;
    setEditError('');

    const check = validateEditMarriageAid(
      editEntry.aid,
      {
        amount: editAmount,
        requestDate: editRequestDate,
        eligibilityStatus: editEligibility,
        eligibilityNotes: editEligibilityNotes,
        notes: editNotes,
      },
      marriageAidDisbursements
    );
    if (!check.ok) {
      setEditError(check.error);
      return;
    }

    setIsSavingEdit(true);
    try {
      const res = await onReviewMarriageAid({
        aidId: editEntry.aid.id,
        action: 'edit',
        amount: editAmount,
        requestDate: editRequestDate,
        eligibilityStatus: editEligibility,
        eligibilityNotes: editEligibilityNotes,
        notes: editNotes,
      });
      if (res.ok) {
        setEditAidId(null);
      } else {
        setEditError(res.error || 'تعذر حفظ التعديلات.');
      }
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleReasonSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reasonModal || !reasonEntry || isSubmittingReason) return;
    setReasonError('');

    const check =
      reasonModal.mode === 'reject'
        ? validateRejectMarriageAid(reasonEntry.aid, actionReason, marriageAidDisbursements)
        : validateCancelMarriageAid(reasonEntry.aid, actionReason, marriageAidDisbursements);

    if (!check.ok) {
      setReasonError(check.error);
      return;
    }

    setIsSubmittingReason(true);
    try {
      const res = await onReviewMarriageAid({
        aidId: reasonEntry.aid.id,
        action: reasonModal.mode,
        reason: actionReason,
      });
      if (res.ok) {
        setReasonModal(null);
        setActionReason('');
      } else {
        setReasonError(res.error || 'تعذر تنفيذ الإجراء.');
      }
    } finally {
      setIsSubmittingReason(false);
    }
  };

  const handleReverseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reverseTarget || isReversing) return;
    setReversalError('');

    const aidEntry = enrichedAids.find((x) => x.aid.id === reverseTarget.aidId);
    if (!aidEntry) return;

    const check = planMarriageAidDisbursementReversal(
      aidEntry.aid,
      reverseTarget.disbursement,
      reversalReason,
      marriageAidDisbursements
    );
    if (!check.ok) {
      setReversalError(check.error);
      return;
    }

    setIsReversing(true);
    try {
      const res = await onReverseMarriageAidDisbursement({
        aidId: reverseTarget.aidId,
        disbursementId: reverseTarget.disbursement.id,
        reason: reversalReason,
      });
      if (res.ok) {
        setReverseTarget(null);
        setReversalReason('');
      } else {
        setReversalError(res.error || 'تعذر عكس سند الصرف.');
      }
    } finally {
      setIsReversing(false);
    }
  };

  const handleApproveAid = async (aidId: string) => {
    if (approvingAidId) return;
    const entry = enrichedAids.find((x) => x.aid.id === aidId);
    if (!entry) return;
    setApprovingAidId(aidId);
    try {
      await onReviewMarriageAid({
        aidId,
        action: 'approve',
        eligibilityStatus: 'مؤهل',
      });
    } finally {
      setApprovingAidId(null);
    }
  };

  const disbursePlanPreview = useMemo(() => {
    if (!disburseEntry) return null;
    return planMarriageAidDisbursement(
      disburseEntry.aid,
      {
        amount: disbAmount,
        disbursementDate: disbDate,
        paymentMethod: disbMethod,
        referenceNumber: disbReference,
        notes: disbNotes,
      },
      marriageAidDisbursements,
      fundLiquidity.netBalanceH
    );
  }, [
    disburseEntry,
    disbAmount,
    disbDate,
    disbMethod,
    disbReference,
    disbNotes,
    marriageAidDisbursements,
    fundLiquidity.netBalanceH,
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="معونة الزواج"
        description="إدارة طلبات وأهلية وصرف معونات الزواج لأعضاء صندوق الإشراف وربط الصرف الفعلي بسجل الصندوق المالي."
        action={
          <button
            type="button"
            onClick={openCreateModal}
            className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center gap-2 px-4 rounded-xl bg-[#2878C8] hover:bg-[#123B70] text-white text-sm font-semibold transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>تسجيل معونة زواج جديدة</span>
          </button>
        }
      />

      {/* Accounting Separation & Liquidity Banner */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="lg:col-span-2 bg-[#EAF3FC] border border-[#4A90D9]/35 rounded-xl px-4 py-3 flex items-start gap-2.5 text-xs text-[#123B70]">
          <Info className="w-4 h-4 text-[#2878C8] shrink-0 mt-0.5" />
          <div className="leading-relaxed space-y-1">
            <div>
              <strong>السياسة المالية والمحاسبية:</strong> معونة الزواج عملية صرف مستقل من الصندوق، لا تُخلط بالاشتراكات أو رسوم التأسيس أو القطات.
            </div>
            <div className="text-[#123B70]/85">
              الطلبات التي «قيد المراجعة» أو «معتمدة ولم تصرف» لا تخصم من رصيد الصندوق إلا عند إصدار سند صرف فعلي (جزئي أو كامل) في سجل النقدية الموحد.
            </div>
          </div>
        </div>
        <div className="bg-white border border-slate-200/80 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-[#16A36A]/10 text-[#127C51] flex items-center justify-center shrink-0">
              <Wallet className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-[11px] font-semibold text-[#5A687A]">الرصيد المتاح حالياً في الصندوق</div>
              <div
                className={`text-sm font-extrabold tabular-nums ${
                  fundLiquidity.netBalance < 0 ? 'text-[#B83838]' : 'text-[#123B70]'
                }`}
              >
                {formatCurrency(fundLiquidity.netBalance, currency)}
              </div>
            </div>
          </div>
          <span className="text-[11px] font-bold px-2.5 py-1 rounded-lg bg-slate-100 text-[#5A687A] shrink-0">
            صافي النقدية
          </span>
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-1 min-[420px]:grid-cols-2 xl:grid-cols-4 gap-3.5 sm:gap-4">
        <StatCard
          title="إجمالي سجلات المعونات"
          value={`${portfolioSummary.totalRequests} سجل`}
          subtitle={`جزئياً: ${portfolioSummary.partiallyDisbursedCount} · بالكامل: ${portfolioSummary.fullyDisbursedCount}`}
          icon={HeartHandshake}
          accent="royal"
        />
        <StatCard
          title="إجمالي المبالغ المعتمدة"
          value={formatCurrency(portfolioSummary.totalApprovedAmount, currency)}
          subtitle="لا تشمل المرفوضة أو الملغاة"
          icon={ShieldCheck}
          accent="blue"
        />
        <StatCard
          title="إجمالي المصروف فعلياً"
          value={formatCurrency(portfolioSummary.totalDisbursedAmount, currency)}
          subtitle="مسجل في سجل النقدية الموحد"
          icon={CheckCircle2}
          accent="green"
        />
        <StatCard
          title="إجمالي غير المصروف المتبقي"
          value={formatCurrency(portfolioSummary.totalRemainingAmount, currency)}
          subtitle={`بانتظار الصرف (${portfolioSummary.approvedUndisbursedCount + portfolioSummary.partiallyDisbursedCount} حالة)`}
          icon={Clock}
          accent="amber"
        />
      </div>

      {/* Explicit Status Breakdown Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        {(
          [
            {
              key: 'all' as const,
              label: 'كل السجلات',
              count: breakdownSummary.totalRequests,
              tone: 'border-slate-200 text-[#123B70]',
            },
            {
              key: 'قيد المراجعة' as const,
              label: 'قيد المراجعة',
              count: breakdownSummary.pendingReviewCount,
              tone: 'border-slate-200 text-[#4A5568]',
            },
            {
              key: 'معتمدة ولم تصرف' as const,
              label: 'معتمدة ولم تصرف',
              count: breakdownSummary.approvedUndisbursedCount,
              tone: 'border-[#2878C8]/25 text-[#123B70]',
            },
            {
              key: 'صُرفت جزئياً' as const,
              label: 'صُرفت جزئياً',
              count: breakdownSummary.partiallyDisbursedCount,
              tone: 'border-[#E99A35]/35 text-[#A6630C]',
            },
            {
              key: 'صُرفت بالكامل' as const,
              label: 'صُرفت بالكامل',
              count: breakdownSummary.fullyDisbursedCount,
              tone: 'border-[#16A36A]/30 text-[#127C51]',
            },
            {
              key: 'closed' as const,
              label: 'مرفوضة / ملغاة',
              count: breakdownSummary.rejectedCount + breakdownSummary.cancelledCount,
              tone: 'border-[#DC5555]/25 text-[#B83838]',
            },
          ] as const
        ).map((item) => {
          const isActive = statusFilter === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setStatusFilter(item.key)}
              className={`rounded-xl border px-3 py-2.5 text-right transition-colors cursor-pointer bg-white ${
                isActive
                  ? 'border-[#2878C8] bg-[#EAF3FC]/70 ring-1 ring-[#2878C8]/30'
                  : `${item.tone} hover:bg-[#F8FAFC]`
              }`}
            >
              <div className="text-[11px] font-semibold text-[#5A687A] truncate">
                {item.label}
              </div>
              <div className="text-base font-extrabold tabular-nums mt-0.5">
                {item.count}
              </div>
            </button>
          );
        })}
      </div>

      {/* Filters */}
      <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-[0_1px_3px_rgba(18,59,112,0.04)] grid grid-cols-1 md:grid-cols-12 gap-3">
        <div className="relative md:col-span-4">
          <Search className="w-4 h-4 text-[#5A687A] absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="بحث باسم العضو، الهوية، رقم الطلب..."
            className="w-full h-11 pr-10 pl-10 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm focus:bg-white focus:outline-none focus:border-[#2878C8]"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="مسح البحث"
              className="absolute left-1.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-lg flex items-center justify-center text-[#5A687A] hover:bg-slate-200/70 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
        <div className="md:col-span-3">
          <select
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as 'all' | CanonicalMarriageAidStatus | 'closed')
            }
            className="w-full h-11 px-3 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm font-medium focus:outline-none focus:border-[#2878C8]"
          >
            <option value="all">جميع حالات المعونة</option>
            {CANONICAL_MARRIAGE_AID_STATUSES.map((st) => (
              <option key={st} value={st}>
                {st}
              </option>
            ))}
            <option value="closed">مرفوضة / ملغاة</option>
          </select>
        </div>
        <div className="md:col-span-2">
          <select
            value={eligibilityFilter}
            onChange={(e) =>
              setEligibilityFilter(e.target.value as 'all' | MarriageAidEligibilityStatus)
            }
            className="w-full h-11 px-3 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm font-medium focus:outline-none focus:border-[#2878C8]"
          >
            <option value="all">كل الأهلية</option>
            {MARRIAGE_AID_ELIGIBILITY_STATUSES.map((el) => (
              <option key={el} value={el}>
                {el}
              </option>
            ))}
          </select>
        </div>
        <div className="md:col-span-3 grid grid-cols-2 gap-2">
          <input
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            aria-label="من تاريخ"
            className="w-full h-11 px-2.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-xs tabular-nums focus:outline-none focus:border-[#2878C8]"
          />
          <input
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            aria-label="إلى تاريخ"
            className="w-full h-11 px-2.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-xs tabular-nums focus:outline-none focus:border-[#2878C8]"
          />
        </div>
      </div>

      {/* Desktop Table */}
      <div className="hidden lg:block bg-white rounded-2xl border border-slate-200/80 shadow-[0_1px_3px_rgba(18,59,112,0.04)] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-right border-collapse">
            <thead>
              <tr className="bg-[#F8FAFC] border-b border-slate-200 text-xs font-bold text-[#5A687A]">
                <th className="py-3.5 px-3.5">رقم الطلب</th>
                <th className="py-3.5 px-3.5">العضو المستفيد</th>
                <th className="py-3.5 px-3.5">الأهلية</th>
                <th className="py-3.5 px-3.5">المعتمد</th>
                <th className="py-3.5 px-3.5">المنصرف</th>
                <th className="py-3.5 px-3.5">المتبقي</th>
                <th className="py-3.5 px-3.5">تاريخ الطلب / آخر صرف</th>
                <th className="py-3.5 px-3.5">الحالة</th>
                <th className="py-3.5 px-3.5 text-center">الإجراءات</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {filteredAids.length === 0 ? (
                <tr>
                  <td colSpan={9} className="p-6">
                    <EmptyState
                      icon={HeartHandshake}
                      title="لا توجد سجلات معونة مطابقة"
                      description="جرّب تعديل الفلاتر أو سجّل طلب معونة زواج جديداً."
                    />
                  </td>
                </tr>
              ) : (
                filteredAids.map(({ aid, memberInfo, computed }) => {
                  const canApprove = computed.canonicalStatus === 'قيد المراجعة';
                  const canDisburse =
                    (computed.canonicalStatus === 'معتمدة ولم تصرف' ||
                      computed.canonicalStatus === 'صُرفت جزئياً') &&
                    computed.eligibilityStatus === 'مؤهل' &&
                    computed.remainingHalalas > 0;
                  const canEdit =
                    computed.canonicalStatus !== 'ملغاة' &&
                    computed.canonicalStatus !== 'مرفوضة';
                  const canReject =
                    computed.disbursedHalalas === 0 &&
                    (computed.canonicalStatus === 'قيد المراجعة' ||
                      computed.canonicalStatus === 'معتمدة ولم تصرف');
                  const canCancel =
                    computed.disbursedHalalas === 0 &&
                    computed.canonicalStatus !== 'ملغاة' &&
                    computed.canonicalStatus !== 'مرفوضة';

                  return (
                    <tr key={aid.id} className="hover:bg-[#F8FAFC]">
                      <td className="py-3.5 px-3.5 text-xs font-bold text-[#5A687A] tabular-nums whitespace-nowrap">
                        {aid.requestNumber || aid.id.slice(0, 8)}
                      </td>
                      <td className="py-3.5 px-3.5">
                        <button
                          type="button"
                          onClick={() => onSelectMember(aid.memberId)}
                          className="font-bold text-[#123B70] hover:text-[#2878C8] hover:underline cursor-pointer text-right block"
                        >
                          {memberInfo.memberName}
                        </button>
                        <div className="text-[11px] text-[#5A687A] tabular-nums mt-0.5">
                          {memberInfo.nationalId} · {memberInfo.groupName}
                        </div>
                      </td>
                      <td className="py-3.5 px-3.5 whitespace-nowrap">
                        <StatusIndicator
                          label={computed.eligibilityStatus}
                          tone={buildEligibilityBadgeTone(computed.eligibilityStatus)}
                        />
                      </td>
                      <td className="py-3.5 px-3.5 font-bold text-[#123B70] tabular-nums whitespace-nowrap">
                        {formatCurrency(computed.approvedAmount, currency)}
                      </td>
                      <td className="py-3.5 px-3.5 font-bold text-[#127C51] tabular-nums whitespace-nowrap">
                        {formatCurrency(computed.disbursedAmount, currency)}
                      </td>
                      <td className="py-3.5 px-3.5 font-bold text-[#A6630C] tabular-nums whitespace-nowrap">
                        {formatCurrency(computed.remainingAmount, currency)}
                      </td>
                      <td className="py-3.5 px-3.5 text-xs tabular-nums whitespace-nowrap">
                        <div>الطلب: {aid.dueDate || '—'}</div>
                        <div className="text-[#5A687A]">
                          الصرف: {aid.lastDisbursementDate || (aid.disbursementDate !== '—' ? aid.disbursementDate : '—')}
                        </div>
                      </td>
                      <td className="py-3.5 px-3.5 whitespace-nowrap">
                        <StatusIndicator
                          label={computed.canonicalStatus}
                          tone={buildMarriageAidStatusBadgeTone(computed.canonicalStatus)}
                        />
                      </td>
                      <td className="py-3.5 px-3.5 whitespace-nowrap">
                        <div className="flex items-center justify-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setDetailAidId(aid.id)}
                            title="التفاصيل وسجل الصرف"
                            aria-label="التفاصيل وسجل الصرف"
                            className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-[#2878C8] hover:bg-[#EAF3FC] cursor-pointer"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                          {canApprove && (
                            <button
                              type="button"
                              disabled={approvingAidId === aid.id}
                              onClick={() => {
                                if (computed.eligibilityStatus === 'مؤهل') {
                                  void handleApproveAid(aid.id);
                                } else {
                                  openEditModal(aid.id);
                                }
                              }}
                              className="h-8 px-2.5 rounded-lg bg-[#EAF3FC] hover:bg-[#2878C8] disabled:opacity-50 text-[#123B70] hover:text-white text-xs font-bold transition-colors cursor-pointer"
                            >
                              {approvingAidId === aid.id ? '...' : 'اعتماد'}
                            </button>
                          )}
                          {canDisburse && (
                            <button
                              type="button"
                              onClick={() => openDisburseModal(aid.id)}
                              className="h-8 px-2.5 rounded-lg bg-[#127C51] hover:bg-[#0e6040] text-white text-xs font-bold transition-colors cursor-pointer inline-flex items-center gap-1"
                            >
                              <Banknote className="w-3.5 h-3.5" />
                              <span>صرف</span>
                            </button>
                          )}
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => openEditModal(aid.id)}
                              title="تعديل"
                              aria-label="تعديل المعونة"
                              className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-[#5A687A] hover:bg-slate-100 cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {canReject && (
                            <button
                              type="button"
                              onClick={() => {
                                setActionReason('');
                                setReasonError('');
                                setReasonModal({ mode: 'reject', aidId: aid.id });
                              }}
                              title="رفض الطلب"
                              aria-label="رفض الطلب"
                              className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-[#DC5555] hover:bg-[#DC5555]/10 cursor-pointer"
                            >
                              <XCircle className="w-4 h-4" />
                            </button>
                          )}
                          {canCancel && (
                            <button
                              type="button"
                              onClick={() => {
                                setActionReason('');
                                setReasonError('');
                                setReasonModal({ mode: 'cancel', aidId: aid.id });
                              }}
                              title="إلغاء معونة غير مصروفة"
                              aria-label="إلغاء معونة غير مصروفة"
                              className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-[#A6630C] hover:bg-[#E99A35]/15 cursor-pointer"
                            >
                              <Ban className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Mobile & Tablet Cards */}
      <div className="lg:hidden space-y-3">
        {filteredAids.length === 0 ? (
          <EmptyState
            icon={HeartHandshake}
            title="لا توجد سجلات معونة مطابقة"
            description="جرّب تعديل الفلاتر أو سجّل طلب معونة زواج جديداً."
          />
        ) : (
          filteredAids.map(({ aid, memberInfo, computed }) => {
            const canApprove = computed.canonicalStatus === 'قيد المراجعة';
            const canDisburse =
              (computed.canonicalStatus === 'معتمدة ولم تصرف' ||
                computed.canonicalStatus === 'صُرفت جزئياً') &&
              computed.eligibilityStatus === 'مؤهل' &&
              computed.remainingHalalas > 0;
            return (
              <div
                key={aid.id}
                className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-[0_1px_3px_rgba(18,59,112,0.04)] space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[11px] font-bold text-[#5A687A] tabular-nums">
                      {aid.requestNumber || aid.id.slice(0, 8)}
                    </div>
                    <button
                      type="button"
                      onClick={() => onSelectMember(aid.memberId)}
                      className="text-sm font-bold text-[#123B70] text-right truncate block cursor-pointer"
                    >
                      {memberInfo.memberName}
                    </button>
                    <div className="text-xs text-[#5A687A] tabular-nums mt-0.5">
                      {memberInfo.nationalId} · {memberInfo.groupName}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1.5 shrink-0">
                    <StatusIndicator
                      label={computed.canonicalStatus}
                      tone={buildMarriageAidStatusBadgeTone(computed.canonicalStatus)}
                    />
                    <StatusIndicator
                      label={computed.eligibilityStatus}
                      tone={buildEligibilityBadgeTone(computed.eligibilityStatus)}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 text-xs p-2.5 rounded-xl bg-[#F8FAFC] text-center tabular-nums">
                  <div>
                    <div className="text-[11px] text-[#5A687A]">المعتمد</div>
                    <div className="font-bold text-[#123B70] mt-0.5">
                      {formatCurrency(computed.approvedAmount, currency)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-[#5A687A]">المنصرف</div>
                    <div className="font-bold text-[#127C51] mt-0.5">
                      {formatCurrency(computed.disbursedAmount, currency)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-[#5A687A]">المتبقي</div>
                    <div className="font-bold text-[#A6630C] mt-0.5">
                      {formatCurrency(computed.remainingAmount, currency)}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#5A687A] tabular-nums">
                  <span>تاريخ الطلب: {aid.dueDate}</span>
                  <span>
                    آخر صرف:{' '}
                    {aid.lastDisbursementDate ||
                      (aid.disbursementDate !== '—' ? aid.disbursementDate : '—')}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setDetailAidId(aid.id)}
                    className="min-h-[42px] rounded-xl bg-slate-100 text-[#172B45] text-xs font-bold cursor-pointer inline-flex items-center justify-center gap-1.5"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>التفاصيل</span>
                  </button>
                  {canDisburse ? (
                    <button
                      type="button"
                      onClick={() => openDisburseModal(aid.id)}
                      className="min-h-[42px] rounded-xl bg-[#127C51] text-white text-xs font-bold cursor-pointer inline-flex items-center justify-center gap-1.5"
                    >
                      <Banknote className="w-3.5 h-3.5" />
                      <span>تسجيل صرف</span>
                    </button>
                  ) : canApprove ? (
                    <button
                      type="button"
                      disabled={approvingAidId === aid.id}
                      onClick={() => {
                        if (computed.eligibilityStatus === 'مؤهل') {
                          void handleApproveAid(aid.id);
                        } else {
                          openEditModal(aid.id);
                        }
                      }}
                      className="min-h-[42px] rounded-xl bg-[#EAF3FC] disabled:opacity-50 text-[#123B70] text-xs font-bold cursor-pointer inline-flex items-center justify-center"
                    >
                      {approvingAidId === aid.id ? 'جاري الاعتماد...' : 'اعتماد الطلب'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openEditModal(aid.id)}
                      disabled={
                        computed.canonicalStatus === 'ملغاة' ||
                        computed.canonicalStatus === 'مرفوضة'
                      }
                      className="min-h-[42px] rounded-xl bg-[#EAF3FC] text-[#123B70] disabled:opacity-40 text-xs font-bold cursor-pointer inline-flex items-center justify-center"
                    >
                      تعديل
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Create Marriage Aid Modal */}
      <Modal
        isOpen={createModalOpen}
        onClose={() => !isCreating && setCreateModalOpen(false)}
        title="تسجيل معونة زواج جديدة"
        subtitle="اختر العضو المستفيد من قاعدة البيانات وحدد الأهلية والمبلغ المعتمد"
        size="lg"
      >
        <form onSubmit={handleCreateSubmit} className="space-y-4">
          {createError && (
            <div className="p-3 rounded-xl bg-[#DC5555]/10 border border-[#DC5555]/25 text-[#B83838] text-xs font-semibold">
              {createError}
            </div>
          )}

          {/* Member Picker from Existing DB Members */}
          <div className="space-y-2">
            <label className="block text-xs font-bold text-[#172B45]">
              1. اختيار العضو المستفيد من قاعدة البيانات
            </label>
            <div className="relative">
              <Search className="w-4 h-4 text-[#5A687A] absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={memberSearch}
                onChange={(e) => setMemberSearch(e.target.value)}
                placeholder="ابحث بالاسم أو رقم الهوية أو الرقم التسلسلي أو المجموعة..."
                className="w-full h-10 pr-9 pl-3 rounded-xl border border-slate-200 bg-[#F8FAFC] text-xs focus:bg-white focus:outline-none focus:border-[#2878C8]"
              />
            </div>

            <div className="max-h-44 overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100">
              {candidateMembers.length === 0 ? (
                <div className="p-3 text-center text-xs text-[#5A687A]">
                  لا يوجد عضو مطابق في قاعدة البيانات. يجب إضافة الأعضاء من قسم الأعضاء أولاً.
                </div>
              ) : (
                candidateMembers.map((m) => {
                  const isSelected = m.id === selectedMemberId;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        setSelectedMemberId(m.id);
                        setRepeatAidAcknowledged(false);
                        setRepeatAidJustification('');
                        setCreateError('');
                      }}
                      className={`w-full text-right px-3 py-2.5 flex items-center justify-between gap-2 text-xs transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-[#EAF3FC] text-[#123B70] font-bold'
                          : 'hover:bg-[#F8FAFC] text-[#172B45]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-semibold">{m.name}</div>
                        <div className="text-[11px] text-[#5A687A] tabular-nums">
                          #{m.serial} · الهوية: {m.nationalId} · {m.groupName}
                        </div>
                      </div>
                      <StatusIndicator
                        label={m.memberStatus}
                        tone={m.memberStatus === 'نشط' ? 'success' : 'neutral'}
                      />
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Selected Member Identity Card */}
          {selectedMember && (
            <div className="p-3.5 rounded-xl bg-[#F8FAFC] border border-slate-200 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div>
                <div className="text-[11px] text-[#5A687A]">الاسم الكامل</div>
                <div className="font-bold text-[#123B70]">{selectedMember.name}</div>
              </div>
              <div>
                <div className="text-[11px] text-[#5A687A]">رقم الهوية</div>
                <div className="font-bold tabular-nums">{selectedMember.nationalId}</div>
              </div>
              <div>
                <div className="text-[11px] text-[#5A687A]">تاريخ الميلاد</div>
                <div className="font-bold tabular-nums">{selectedMember.birthDate || '—'}</div>
              </div>
              <div>
                <div className="text-[11px] text-[#5A687A]">المجموعة</div>
                <div className="font-bold">{selectedMember.groupName}</div>
              </div>
            </div>
          )}

          {/* Repeat Marriage Aid Warning & Confirmation */}
          {selectedMember && selectedMemberPriorSummary?.hasPriorAid && (
            <div className="p-3.5 rounded-xl bg-[#E99A35]/10 border border-[#E99A35]/40 space-y-2.5 text-xs">
              <div className="flex items-start gap-2 text-[#8F5306] font-bold">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  تنبيه: العضو «{selectedMember.name}» لديه ({selectedMemberPriorSummary.allPriorAids.length}) سجل معونة زواج سابق
                  {selectedMemberPriorSummary.hasActiveOrCompletedAid && (
                    <span>
                      {' '}
                      بإجمالي معتمد {formatCurrency(selectedMemberPriorSummary.totalApprovedPrior, currency)} ومنصرف{' '}
                      {formatCurrency(selectedMemberPriorSummary.totalDisbursedPrior, currency)}.
                    </span>
                  )}
                </div>
              </div>

              <div className="space-y-1 max-h-24 overflow-y-auto bg-white/80 rounded-lg p-2 border border-[#E99A35]/20">
                {selectedMemberPriorSummary.allPriorAids.map((pa) => {
                  const pc = computeMarriageAidAmounts(pa, marriageAidDisbursements);
                  return (
                    <div key={pa.id} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="font-semibold text-[#172B45]">
                        {pa.requestNumber || pa.id.slice(0, 8)} · تاريخ {pa.dueDate}
                      </span>
                      <span className="tabular-nums text-[#5A687A]">
                        المعتمد: {formatCurrency(pc.approvedAmount, currency)} · المنصرف: {formatCurrency(pc.disbursedAmount, currency)} · {pc.canonicalStatus}
                      </span>
                    </div>
                  );
                })}
              </div>

              {selectedMemberPriorSummary.hasActiveOrCompletedAid && repeatPolicy === 'single_only' && (
                <div className="text-[#B83838] font-bold">
                  سياسة الصندوق الحالية مضبوطة على «معونة واحدة فقط لكل عضو»، ولا يمكن تسجيل طلب جديد ما لم يتم تعديل السياسة من الإعدادات أو إلغاء الطلب غير المصروف.
                </div>
              )}

              {selectedMemberPriorSummary.hasActiveOrCompletedAid &&
                repeatPolicy === 'require_confirmation' && (
                  <div className="space-y-2 pt-1">
                    <label className="flex items-start gap-2 cursor-pointer font-semibold text-[#172B45]">
                      <input
                        type="checkbox"
                        checked={repeatAidAcknowledged}
                        onChange={(e) => setRepeatAidAcknowledged(e.target.checked)}
                        className="mt-0.5 w-4 h-4 accent-[#2878C8]"
                      />
                      <span>
                        أقر بأن هذا العضو لديه معونة زواج سابقة وأؤكد الرغبة في تسجيل معونة جديدة بشكل متعمد.
                      </span>
                    </label>
                    <div>
                      <label className="block text-[11px] font-bold text-[#172B45] mb-1">
                        مبرر تكرار المعونة (إلزامي)
                      </label>
                      <input
                        type="text"
                        value={repeatAidJustification}
                        onChange={(e) => setRepeatAidJustification(e.target.value)}
                        placeholder="مثال: موافقة مجلس الإدارة على دعم إضافي / حالة استثنائية..."
                        className="w-full h-10 px-3 rounded-lg border border-[#E99A35]/40 bg-white text-xs focus:outline-none focus:border-[#2878C8]"
                      />
                    </div>
                  </div>
                )}
            </div>
          )}

          {/* Eligibility & Financials */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                حالة الأهلية (تحدد بواسطة المدير)
              </label>
              <select
                value={createEligibility}
                onChange={(e) => {
                  const val = e.target.value as MarriageAidEligibilityStatus;
                  setCreateEligibility(val);
                  if (val !== 'مؤهل' && createInitialStage === 'معتمدة ولم تصرف') {
                    setCreateInitialStage('قيد المراجعة');
                  }
                }}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
              >
                {MARRIAGE_AID_ELIGIBILITY_STATUSES.map((el) => (
                  <option key={el} value={el}>
                    {el}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                حالة الطلب الابتدائية
              </label>
              <select
                value={createInitialStage}
                onChange={(e) =>
                  setCreateInitialStage(e.target.value as 'قيد المراجعة' | 'معتمدة ولم تصرف')
                }
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
              >
                <option value="قيد المراجعة">قيد المراجعة (يتطلب اعتماداً لاحقاً)</option>
                <option value="معتمدة ولم تصرف" disabled={createEligibility !== 'مؤهل'}>
                  معتمدة ولم تصرف (جاهزة للصرف)
                </option>
              </select>
            </div>
          </div>

          <div
            className={`grid grid-cols-1 ${
              createInitialStage === 'معتمدة ولم تصرف' ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
            } gap-3.5`}
          >
            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                قيمة المعونة المعتمدة ({currency})
              </label>
              <input
                type="number"
                required
                min={1}
                step="0.01"
                value={createAmount}
                onChange={(e) => setCreateAmount(Number(e.target.value))}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm font-bold tabular-nums focus:outline-none focus:border-[#2878C8]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                تاريخ الطلب / الاستحقاق
              </label>
              <input
                type="date"
                required
                value={createRequestDate}
                onChange={(e) => setCreateRequestDate(e.target.value)}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm tabular-nums focus:outline-none focus:border-[#2878C8]"
              />
            </div>

            {createInitialStage === 'معتمدة ولم تصرف' && (
              <div>
                <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                  تاريخ الموافقة
                </label>
                <input
                  type="date"
                  required
                  value={createApprovalDate}
                  onChange={(e) => setCreateApprovalDate(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm tabular-nums focus:outline-none focus:border-[#2878C8]"
                />
              </div>
            )}
          </div>

          <div>
            <label className="block text-xs font-bold text-[#172B45] mb-1.5">
              ملاحظات التحقق من الأهلية
            </label>
            <input
              type="text"
              value={createEligibilityNotes}
              onChange={(e) => setCreateEligibilityNotes(e.target.value)}
              placeholder="مثال: تم الاطلاع على عقد النكاح..."
              className="w-full h-10 px-3.5 rounded-xl border border-slate-200 text-xs focus:outline-none focus:border-[#2878C8]"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-[#172B45] mb-1.5">ملاحظات عامة</label>
            <textarea
              rows={2}
              value={createNotes}
              onChange={(e) => setCreateNotes(e.target.value)}
              placeholder="ملاحظات إضافية حول الطلب..."
              className="w-full p-3 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
            />
          </div>

          <div className="px-3.5 py-2.5 rounded-xl bg-[#F8FAFC] border border-slate-200/80 flex items-center justify-between text-xs">
            <span className="text-[#5A687A]">المسؤول الذي يسجل العملية:</span>
            <strong className="text-[#123B70]">{currentUser.name}</strong>
          </div>

          <div className="pt-2 flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5">
            <button
              type="button"
              disabled={isCreating}
              onClick={() => setCreateModalOpen(false)}
              className="w-full sm:w-auto min-h-[44px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-[#172B45] cursor-pointer"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={isCreating || !selectedMemberId}
              className="w-full sm:w-auto min-h-[44px] px-5 rounded-xl bg-[#2878C8] hover:bg-[#123B70] disabled:opacity-50 text-sm font-semibold text-white cursor-pointer"
            >
              {isCreating ? 'جاري الحفظ...' : 'حفظ المعونة'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Dedicated Disbursement Modal */}
      <Modal
        isOpen={Boolean(disburseEntry)}
        onClose={() => !isDisbursing && setDisburseAidId(null)}
        title="تسجيل سند صرف معونة زواج"
        subtitle={
          disburseEntry
            ? `${disburseEntry.memberInfo.memberName} · ${disburseEntry.aid.requestNumber || ''}`
            : undefined
        }
      >
        {disburseEntry && (
          <form onSubmit={handleDisburseSubmit} className="space-y-4">
            {disbError && (
              <div className="p-3 rounded-xl bg-[#DC5555]/12 border border-[#DC5555]/35 text-[#B83838] text-xs font-bold flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{disbError}</span>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 p-3 rounded-xl bg-[#F8FAFC] border border-slate-200 text-center text-xs tabular-nums">
              <div>
                <div className="text-[11px] text-[#5A687A]">المعتمد</div>
                <div className="font-bold text-[#123B70] mt-0.5">
                  {formatCurrency(disburseEntry.computed.approvedAmount, currency)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-[#5A687A]">المصروف سابقاً</div>
                <div className="font-bold text-[#127C51] mt-0.5">
                  {formatCurrency(disburseEntry.computed.disbursedAmount, currency)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-[#5A687A]">المتبقي للصرف</div>
                <div className="font-bold text-[#A6630C] mt-0.5">
                  {formatCurrency(disburseEntry.computed.remainingAmount, currency)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-[#5A687A]">رصيد الصندوق المتاح</div>
                <div
                  className={`font-extrabold mt-0.5 ${
                    toHalalas(disbAmount) > fundLiquidity.netBalanceH
                      ? 'text-[#B83838]'
                      : 'text-[#127C51]'
                  }`}
                >
                  {formatCurrency(fundLiquidity.netBalance, currency)}
                </div>
              </div>
            </div>

            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                <label className="text-xs font-bold text-[#172B45]">
                  مبلغ الصرف الفعلي ({currency})
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setDisbAmount(disburseEntry.computed.remainingAmount);
                      setDisbError('');
                    }}
                    className="text-[11px] font-bold px-2 py-0.5 rounded bg-[#EAF3FC] text-[#123B70] hover:bg-[#2878C8] hover:text-white cursor-pointer"
                  >
                    كامل المتبقي
                  </button>
                  {fundLiquidity.netBalanceH > 0 &&
                    fundLiquidity.netBalanceH < disburseEntry.computed.remainingHalalas && (
                      <button
                        type="button"
                        onClick={() => {
                          setDisbAmount(fundLiquidity.netBalance);
                          setDisbError('');
                        }}
                        className="text-[11px] font-bold px-2 py-0.5 rounded bg-[#16A36A]/15 text-[#127C51] hover:bg-[#127C51] hover:text-white cursor-pointer"
                      >
                        المتاح بالصندوق ({formatCurrency(fundLiquidity.netBalance, currency)})
                      </button>
                    )}
                  {disburseEntry.computed.remainingAmount >= 2 && (
                    <button
                      type="button"
                      onClick={() => {
                        setDisbAmount(
                          fromHalalas(Math.floor(disburseEntry.computed.remainingHalalas / 2))
                        );
                        setDisbError('');
                      }}
                      className="text-[11px] font-bold px-2 py-0.5 rounded bg-slate-100 text-[#5A687A] hover:bg-slate-200 cursor-pointer"
                    >
                      دفعة نصفية
                    </button>
                  )}
                </div>
              </div>
              <input
                type="number"
                required
                min={0.01}
                step="0.01"
                max={disburseEntry.computed.remainingAmount}
                value={disbAmount}
                onChange={(e) => {
                  setDisbAmount(Number(e.target.value));
                  if (disbError) setDisbError('');
                }}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm font-bold tabular-nums focus:outline-none focus:border-[#2878C8]"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                  تاريخ الصرف الفعلي
                </label>
                <input
                  type="date"
                  required
                  value={disbDate}
                  onChange={(e) => setDisbDate(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm tabular-nums focus:outline-none focus:border-[#2878C8]"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-[#172B45] mb-1.5">طريقة الصرف</label>
                <select
                  value={disbMethod}
                  onChange={(e) => setDisbMethod(e.target.value as PaymentMethod)}
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
                >
                  {VALID_DISBURSEMENT_METHODS.map((pm) => (
                    <option key={pm} value={pm}>
                      {pm}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                رقم المرجع / الحوالة البنكية (اختياري)
              </label>
              <input
                type="text"
                value={disbReference}
                onChange={(e) => setDisbReference(e.target.value)}
                placeholder="مثال: رقم الحوالة أو الشيك..."
                className="w-full h-10 px-3.5 rounded-xl border border-slate-200 text-xs focus:outline-none focus:border-[#2878C8]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                ملاحظات سند الصرف
              </label>
              <textarea
                rows={2}
                value={disbNotes}
                onChange={(e) => setDisbNotes(e.target.value)}
                placeholder="بيان التسليم أو ملاحظات الصرف..."
                className="w-full p-3 rounded-xl border border-slate-200 text-xs focus:outline-none focus:border-[#2878C8]"
              />
            </div>

            {disbursePlanPreview?.ok && (
              <div className="p-3 rounded-xl bg-[#EAF3FC] border border-[#4A90D9]/30 text-xs space-y-1 text-[#123B70]">
                <div className="flex justify-between">
                  <span>الحالة بعد هذا الصرف:</span>
                  <strong>{disbursePlanPreview.data.nextStatus}</strong>
                </div>
                <div className="flex justify-between tabular-nums">
                  <span>المتبقي بعد الصرف:</span>
                  <strong>{formatCurrency(disbursePlanPreview.data.nextRemainingAmount, currency)}</strong>
                </div>
                <div className="flex justify-between tabular-nums">
                  <span>رصيد الصندوق المتاح حالياً:</span>
                  <strong>{formatCurrency(fundLiquidity.netBalance, currency)}</strong>
                </div>
              </div>
            )}

            {disbursePlanPreview &&
              !disbursePlanPreview.ok &&
              disbursePlanPreview.code === 'INSUFFICIENT_FUND_BALANCE' && (
                <div className="p-3.5 rounded-xl bg-[#DC5555]/10 border border-[#DC5555]/35 text-[#B83838] text-xs font-semibold flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#DC5555]" />
                  <div className="space-y-1">
                    <div>{disbursePlanPreview.error}</div>
                    <div className="text-[11px] font-medium text-[#991B1B]">
                      لا يسمح النظام بصرف مبلغ يتجاوز الرصيد المتاح في الصندوق؛ يمكنك صرف مبلغ ضمن الرصيد المتاح أو الانتظار حتى تتوفر سيولة كافية.
                    </div>
                  </div>
                </div>
              )}

            <div className="px-3.5 py-2 rounded-xl bg-[#F8FAFC] border border-slate-200/80 flex items-center justify-between text-xs">
              <span className="text-[#5A687A]">المسؤول المسجل للسند:</span>
              <strong className="text-[#123B70]">{currentUser.name}</strong>
            </div>

            <div className="pt-2 flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5">
              <button
                type="button"
                disabled={isDisbursing}
                onClick={() => setDisburseAidId(null)}
                className="w-full sm:w-auto min-h-[44px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-[#172B45] cursor-pointer"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={isDisbursing}
                className="w-full sm:w-auto min-h-[44px] px-5 rounded-xl bg-[#127C51] hover:bg-[#0e6040] disabled:opacity-50 text-sm font-semibold text-white cursor-pointer"
              >
                {isDisbursing ? 'جاري اعتماد الصرف...' : 'اعتماد وتسجيل الصرف الفعلي'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Edit & Eligibility Review Modal */}
      <Modal
        isOpen={Boolean(editEntry)}
        onClose={() => !isSavingEdit && setEditAidId(null)}
        title="تعديل ومراجعة معونة الزواج"
        subtitle={editEntry?.memberInfo.memberName}
      >
        {editEntry && (
          <form onSubmit={handleEditSubmit} className="space-y-4">
            {editError && (
              <div className="p-3 rounded-xl bg-[#DC5555]/10 border border-[#DC5555]/25 text-[#B83838] text-xs font-semibold">
                {editError}
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                  المبلغ المعتمد ({currency})
                </label>
                <input
                  type="number"
                  required
                  min={Math.max(1, editEntry.computed.disbursedAmount)}
                  step="0.01"
                  value={editAmount}
                  onChange={(e) => setEditAmount(Number(e.target.value))}
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm font-bold tabular-nums focus:outline-none focus:border-[#2878C8]"
                />
                {editEntry.computed.disbursedHalalas > 0 && (
                  <p className="text-[11px] text-[#5A687A] mt-1">
                    الحد الأدنى المسموح هو المصروف فعلياً: {formatCurrency(editEntry.computed.disbursedAmount, currency)}
                  </p>
                )}
              </div>
              <div>
                <label className="block text-xs font-bold text-[#172B45] mb-1.5">
                  تاريخ الطلب / الاستحقاق
                </label>
                <input
                  type="date"
                  required
                  value={editRequestDate}
                  onChange={(e) => setEditRequestDate(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm tabular-nums focus:outline-none focus:border-[#2878C8]"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">حالة الأهلية</label>
              <select
                value={editEligibility}
                onChange={(e) => setEditEligibility(e.target.value as MarriageAidEligibilityStatus)}
                disabled={editEntry.computed.disbursedHalalas > 0}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm disabled:bg-slate-100 focus:outline-none focus:border-[#2878C8]"
              >
                {MARRIAGE_AID_ELIGIBILITY_STATUSES.map((el) => (
                  <option key={el} value={el}>
                    {el}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">ملاحظات الأهلية</label>
              <input
                type="text"
                value={editEligibilityNotes}
                onChange={(e) => setEditEligibilityNotes(e.target.value)}
                className="w-full h-10 px-3.5 rounded-xl border border-slate-200 text-xs focus:outline-none focus:border-[#2878C8]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">الملاحظات</label>
              <textarea
                rows={2}
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
                className="w-full p-3 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
              />
            </div>

            <div className="pt-2 flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5">
              <button
                type="button"
                disabled={isSavingEdit}
                onClick={() => setEditAidId(null)}
                className="w-full sm:w-auto min-h-[44px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-[#172B45] cursor-pointer"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={isSavingEdit}
                className="w-full sm:w-auto min-h-[44px] px-5 rounded-xl bg-[#2878C8] hover:bg-[#123B70] disabled:opacity-50 text-sm font-semibold text-white cursor-pointer"
              >
                {isSavingEdit ? 'جاري الحفظ...' : 'حفظ التعديلات'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Reject / Cancel Modal */}
      <Modal
        isOpen={Boolean(reasonModal && reasonEntry)}
        onClose={() => !isSubmittingReason && setReasonModal(null)}
        title={reasonModal?.mode === 'reject' ? 'رفض طلب معونة الزواج' : 'إلغاء معونة غير مصروفة'}
        subtitle={reasonEntry?.memberInfo.memberName}
        size="sm"
      >
        <form onSubmit={handleReasonSubmit} className="space-y-4">
          {reasonError && (
            <div className="p-3 rounded-xl bg-[#DC5555]/10 border border-[#DC5555]/25 text-[#B83838] text-xs font-semibold">
              {reasonError}
            </div>
          )}
          <p className="text-xs text-[#5A687A] leading-relaxed">
            {reasonModal?.mode === 'reject'
              ? 'يُحفظ الطلب في السجل كطلب مرفوض مع توثيق سبب الرفض دون حذف السجل.'
              : 'الإلغاء الإداري متاح فقط للمعونات التي لم يُصرف منها أي مبلغ، ويحتفظ السجل بتاريخ التدقيق كاملاً.'}
          </p>
          <div>
            <label className="block text-xs font-bold text-[#172B45] mb-1.5">
              {reasonModal?.mode === 'reject' ? 'سبب الرفض (إلزامي)' : 'سبب الإلغاء (إلزامي)'}
            </label>
            <textarea
              rows={3}
              required
              value={actionReason}
              onChange={(e) => setActionReason(e.target.value)}
              placeholder="اكتب السبب بوضوح..."
              className="w-full p-3 rounded-xl border border-slate-200 text-xs focus:outline-none focus:border-[#2878C8]"
            />
          </div>
          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
            <button
              type="button"
              disabled={isSubmittingReason}
              onClick={() => setReasonModal(null)}
              className="min-h-[42px] px-4 rounded-xl bg-slate-100 text-xs font-bold text-[#172B45] cursor-pointer"
            >
              تراجع
            </button>
            <button
              type="submit"
              disabled={isSubmittingReason}
              className="min-h-[42px] px-4 rounded-xl bg-[#DC5555] hover:bg-[#b83838] text-white text-xs font-bold cursor-pointer"
            >
              {isSubmittingReason
                ? 'جاري التنفيذ...'
                : reasonModal?.mode === 'reject'
                  ? 'تأكيد الرفض'
                  : 'تأكيد الإلغاء'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Details & Disbursement Voucher Ledger Modal */}
      <Modal
        isOpen={Boolean(detailEntry)}
        onClose={() => setDetailAidId(null)}
        title="تفاصيل معونة الزواج وسندات الصرف"
        subtitle={
          detailEntry
            ? `${detailEntry.memberInfo.memberName} · ${detailEntry.aid.requestNumber || detailEntry.aid.id.slice(0, 8)}`
            : undefined
        }
        size="lg"
      >
        {detailEntry && (
          <div className="space-y-4 text-sm">
            <div className="p-4 rounded-xl bg-[#F8FAFC] border border-slate-200/80 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="flex justify-between gap-2">
                <span className="text-[#5A687A]">رقم الطلب:</span>
                <strong className="tabular-nums">{detailEntry.aid.requestNumber || '—'}</strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#5A687A]">العضو المستفيد:</span>
                <button
                  type="button"
                  onClick={() => {
                    setDetailAidId(null);
                    onSelectMember(detailEntry.aid.memberId);
                  }}
                  className="font-bold text-[#2878C8] hover:underline cursor-pointer"
                >
                  {detailEntry.memberInfo.memberName}
                </button>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#5A687A]">رقم الهوية:</span>
                <strong className="tabular-nums">{detailEntry.memberInfo.nationalId}</strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#5A687A]">المجموعة:</span>
                <strong>{detailEntry.memberInfo.groupName}</strong>
              </div>
              <div className="flex justify-between gap-2 items-center">
                <span className="text-[#5A687A]">حالة الأهلية:</span>
                <StatusIndicator
                  label={detailEntry.computed.eligibilityStatus}
                  tone={buildEligibilityBadgeTone(detailEntry.computed.eligibilityStatus)}
                />
              </div>
              <div className="flex justify-between gap-2 items-center">
                <span className="text-[#5A687A]">حالة المعونة:</span>
                <StatusIndicator
                  label={detailEntry.computed.canonicalStatus}
                  tone={buildMarriageAidStatusBadgeTone(detailEntry.computed.canonicalStatus)}
                />
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#5A687A]">المبلغ المعتمد:</span>
                <strong className="text-[#123B70] tabular-nums">
                  {formatCurrency(detailEntry.computed.approvedAmount, currency)}
                </strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#5A687A]">المنصرف فعلياً:</span>
                <strong className="text-[#127C51] tabular-nums">
                  {formatCurrency(detailEntry.computed.disbursedAmount, currency)}
                </strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#5A687A]">المتبقي للصرف:</span>
                <strong className="text-[#A6630C] tabular-nums">
                  {formatCurrency(detailEntry.computed.remainingAmount, currency)}
                </strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#5A687A]">تاريخ الطلب:</span>
                <strong className="tabular-nums">{detailEntry.aid.dueDate}</strong>
              </div>
              {detailEntry.aid.approvalDate && (
                <div className="flex justify-between gap-2">
                  <span className="text-[#5A687A]">تاريخ الاعتماد:</span>
                  <strong className="tabular-nums">
                    {detailEntry.aid.approvalDate} ({detailEntry.aid.approvedByName || 'المدير'})
                  </strong>
                </div>
              )}
              {detailEntry.aid.repeatAidJustification && (
                <div className="sm:col-span-2 p-2.5 rounded-lg bg-[#E99A35]/10 text-[#8F5306]">
                  <strong>مبرر التكرار:</strong> {detailEntry.aid.repeatAidJustification}
                </div>
              )}
              {detailEntry.aid.rejectionReason && (
                <div className="sm:col-span-2 p-2.5 rounded-lg bg-[#DC5555]/10 text-[#B83838]">
                  <strong>سبب الرفض:</strong> {detailEntry.aid.rejectionReason}
                </div>
              )}
              {detailEntry.aid.cancellationReason && (
                <div className="sm:col-span-2 p-2.5 rounded-lg bg-[#DC5555]/10 text-[#B83838]">
                  <strong>سبب الإلغاء:</strong> {detailEntry.aid.cancellationReason}
                </div>
              )}
            </div>

            {detailEntry.aid.notes && (
              <div>
                <div className="text-xs font-bold text-[#172B45] mb-1">الملاحظات</div>
                <p className="text-xs text-[#5A687A] leading-relaxed p-3 rounded-xl border border-slate-200">
                  {detailEntry.aid.notes}
                </p>
              </div>
            )}

            {/* Disbursement Vouchers History */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold text-[#123B70] flex items-center gap-1.5">
                  <FileText className="w-4 h-4 text-[#2878C8]" />
                  <span>سجل سندات الصرف والعكوسات ({detailEntry.disbursements.length})</span>
                </h4>
              </div>

              {detailEntry.disbursements.length === 0 ? (
                <div className="p-4 rounded-xl border border-dashed border-slate-200 text-center text-xs text-[#5A687A]">
                  لم تُسجل أي سندات صرف فعلية لهذه المعونة حتى الآن.
                </div>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto">
                  {detailEntry.disbursements.map((d) => {
                    const isRevEntry = d.entryType === 'reversal';
                    return (
                      <div
                        key={d.id}
                        className={`p-3 rounded-xl border text-xs space-y-1.5 ${
                          isRevEntry
                            ? 'bg-[#DC5555]/5 border-[#DC5555]/25'
                            : d.isReversed
                              ? 'bg-slate-50 border-slate-200 opacity-75'
                              : 'bg-white border-slate-200'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-[#123B70] tabular-nums">
                              {d.voucherNumber}
                            </span>
                            <StatusIndicator
                              label={
                                isRevEntry
                                  ? 'قيد عكسي'
                                  : d.isReversed
                                    ? 'معكوس'
                                    : 'صرف معتمد'
                              }
                              tone={isRevEntry || d.isReversed ? 'danger' : 'success'}
                            />
                          </div>
                          <span
                            className={`font-extrabold tabular-nums ${
                              isRevEntry ? 'text-[#B83838]' : 'text-[#127C51]'
                            }`}
                          >
                            {isRevEntry ? '+' : '-'} {formatCurrency(d.amount, currency)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#5A687A]">
                          <span className="tabular-nums">
                            التاريخ: {d.disbursementDate} · الطريقة: {d.paymentMethod}
                            {d.referenceNumber ? ` · مرجع: ${d.referenceNumber}` : ''}
                          </span>
                          <span>بواسطة: {d.recordedByName || 'المدير'}</span>
                        </div>
                        {d.notes && <div className="text-[11px] text-[#5A687A]">{d.notes}</div>}
                        {d.isReversed && d.reversalReason && (
                          <div className="text-[11px] text-[#B83838]">
                            سبب العكس: {d.reversalReason}
                          </div>
                        )}
                        {!isRevEntry && !d.isReversed && (
                          <div className="pt-1 flex justify-end">
                            <button
                              type="button"
                              onClick={() => {
                                setReversalReason('');
                                setReversalError('');
                                setReverseTarget({ aidId: detailEntry.aid.id, disbursement: d });
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#DC5555]/10 hover:bg-[#DC5555] text-[#B83838] hover:text-white text-[11px] font-bold transition-colors cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>عكس سند الصرف</span>
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex flex-wrap justify-end gap-2 pt-2">
              {detailEntry.computed.canonicalStatus === 'قيد المراجعة' &&
                detailEntry.computed.eligibilityStatus === 'مؤهل' && (
                  <button
                    type="button"
                    onClick={() => {
                      void handleApproveAid(detailEntry.aid.id);
                    }}
                    className="min-h-[42px] px-4 rounded-xl bg-[#EAF3FC] hover:bg-[#2878C8] text-[#123B70] hover:text-white text-xs font-bold cursor-pointer"
                  >
                    اعتماد المعونة
                  </button>
                )}
              {(detailEntry.computed.canonicalStatus === 'معتمدة ولم تصرف' ||
                detailEntry.computed.canonicalStatus === 'صُرفت جزئياً') &&
                detailEntry.computed.eligibilityStatus === 'مؤهل' &&
                detailEntry.computed.remainingHalalas > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = detailEntry.aid.id;
                      setDetailAidId(null);
                      openDisburseModal(targetId);
                    }}
                    className="min-h-[42px] px-4 rounded-xl bg-[#127C51] hover:bg-[#0e6040] text-white text-xs font-bold cursor-pointer inline-flex items-center gap-1.5"
                  >
                    <Banknote className="w-4 h-4" />
                    <span>تسجيل صرف</span>
                  </button>
                )}
              <button
                type="button"
                onClick={() => setDetailAidId(null)}
                className="min-h-[42px] px-5 rounded-xl bg-[#2878C8] hover:bg-[#123B70] text-white text-xs font-bold cursor-pointer"
              >
                إغلاق
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Reverse Disbursement Modal */}
      <Modal
        isOpen={Boolean(reverseTarget)}
        onClose={() => !isReversing && setReverseTarget(null)}
        title="عكس سند صرف معونة زواج"
        subtitle={reverseTarget?.disbursement.voucherNumber}
        size="sm"
      >
        <form onSubmit={handleReverseSubmit} className="space-y-4">
          {reversalError && (
            <div className="p-3 rounded-xl bg-[#DC5555]/10 border border-[#DC5555]/25 text-[#B83838] text-xs font-semibold">
              {reversalError}
            </div>
          )}
          <div className="p-3 rounded-xl bg-[#F8FAFC] border border-slate-200 text-xs space-y-1">
            <div className="flex justify-between">
              <span className="text-[#5A687A]">رقم السند:</span>
              <strong className="tabular-nums">{reverseTarget?.disbursement.voucherNumber}</strong>
            </div>
            <div className="flex justify-between">
              <span className="text-[#5A687A]">المبلغ المعكوس:</span>
              <strong className="text-[#B83838] tabular-nums">
                {formatCurrency(reverseTarget?.disbursement.amount ?? 0, currency)}
              </strong>
            </div>
          </div>
          <p className="text-xs text-[#5A687A] leading-relaxed">
            سيُحفظ السند الأصلي مع وسم «معكوس»، وسيُنشأ قيد عكسي في سجل سندات الصرف وقيد تسوية في سجل النقدية لإرجاع المبلغ إلى رصيد الصندوق والمتبقي للمعونة.
          </p>
          <div>
            <label className="block text-xs font-bold text-[#172B45] mb-1.5">
              سبب العكس أو التصحيح (إلزامي)
            </label>
            <textarea
              rows={3}
              required
              value={reversalReason}
              onChange={(e) => setReversalReason(e.target.value)}
              placeholder="مثال: إدخال مبلغ خاطئ / لم يتم تسليم الحوالة..."
              className="w-full p-3 rounded-xl border border-slate-200 text-xs focus:outline-none focus:border-[#2878C8]"
            />
          </div>
          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
            <button
              type="button"
              disabled={isReversing}
              onClick={() => setReverseTarget(null)}
              className="min-h-[42px] px-4 rounded-xl bg-slate-100 text-xs font-bold text-[#172B45] cursor-pointer"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={isReversing}
              className="min-h-[42px] px-4 rounded-xl bg-[#DC5555] hover:bg-[#b83838] text-white text-xs font-bold cursor-pointer"
            >
              {isReversing ? 'جاري العكس...' : 'تأكيد عكس السند'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
