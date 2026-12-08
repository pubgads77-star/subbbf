import React, { useMemo, useState, useEffect } from 'react';
import {
  Wallet,
  TrendingUp,
  TrendingDown,
  Search,
  Filter,
  Eye,
  FileSpreadsheet,
  Printer,
  Loader2,
  ChevronLeft,
  ChevronRight,
  BookOpen,
  X,
  Scale,
  Copy,
  Check,
  ShieldCheck,
  ShieldAlert,
  RefreshCw,
  ArrowRightLeft,
} from 'lucide-react';
import {
  CashTransaction,
  CashTransactionCategory,
  CashTransactionDirection,
  Expense,
  MarriageAid,
  MarriageAidDisbursement,
  PageId,
  PaymentRecord,
  SystemUser,
  YearConfig,
} from '../types';
import { EmptyState, Modal, PageHeader, StatCard, StatusIndicator } from '../components/ui/SharedUI';
import {
  addCurrency,
  formatCurrency,
  fromHalalas,
  getTodayIsoDate,
  subtractCurrency,
} from '../utils/formatters';
import { isFundManager } from '../services/rbac';
import {
  ReconciliationProposedAction,
  buildFinancialReconciliationReport,
  planHistoricalCashMigration,
} from '../utils/reconciliation';
import {
  annotateCashTransactionsRunningBalance,
  computeUnifiedFundBalance,
  formatCashCreatedAtLabel,
} from '../utils/fundBalance';
import { downloadReportExcel } from '../utils/exportReports';

const CATEGORIES: { value: CashTransactionCategory; label: string }[] = [
  { value: 'subscription', label: 'اشتراكات' },
  { value: 'general_expense', label: 'مصروفات عامة' },
  { value: 'marriage_aid', label: 'معونة زواج' },
  { value: 'qitta', label: 'قطات (معزولة)' },
  { value: 'other', label: 'أخرى' },
];

const categoryLabels: Record<string, string> = {
  subscription: 'اشتراكات',
  general_expense: 'مصروفات عامة',
  marriage_aid: 'معونة زواج',
  qitta: 'قطات',
  other: 'أخرى',
};

const directionLabels: Record<CashTransactionDirection, string> = {
  income: 'داخل',
  expense: 'خارج',
};

const sourceTypeLabels: Record<string, string> = {
  subscription: 'سداد اشتراك',
  general_expense: 'مصروف',
  marriage_aid: 'معونة زواج',
  qitta: 'قطة',
  other: 'أخرى',
};

const entryTypeLabels: Record<string, string> = {
  entry: 'قيد أساسي',
  reversal: 'قيد عكس',
  adjustment: 'قيد تسوية',
};

function getCategoryLabel(cat: string): string {
  return categoryLabels[cat] ?? cat;
}

function getSourceTypeLabel(src: string): string {
  return sourceTypeLabels[src] ?? src;
}

export function CashTransactionsPage({
  currentUser,
  payments = [],
  expenses = [],
  allCashTransactions = [],
  marriageAids = [],
  marriageAidDisbursements = [],
  yearConfigs = [],
  onExecuteHistoricalMigration,
  onRefreshCashLedger,
}: {
  currentUser: SystemUser;
  payments?: PaymentRecord[];
  expenses?: Expense[];
  allCashTransactions?: CashTransaction[];
  marriageAids?: MarriageAid[];
  marriageAidDisbursements?: MarriageAidDisbursement[];
  yearConfigs?: YearConfig[];
  onExecuteHistoricalMigration?: (
    actions: ReconciliationProposedAction[]
  ) => Promise<{ ok: boolean; migratedCount?: number; skippedCount?: number; error?: string }>;
  onRefreshCashLedger?: () => Promise<void>;
  onNavigate?: (page: PageId) => void;
}) {
  const canAudit = isFundManager(currentUser);
  const [refreshing, setRefreshing] = useState(false);
  const [page, setPage] = useState(1);
  const pageSize = 50;

  const [search, setSearch] = useState('');
  const [yearFilter, setYearFilter] = useState<number | 'all'>('all');
  const [directionFilter, setDirectionFilter] = useState<'all' | CashTransactionDirection>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | CashTransactionCategory>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState(getTodayIsoDate());

  const [detailTransaction, setDetailTransaction] = useState<CashTransaction | null>(null);
  const [showReconciliation, setShowReconciliation] = useState(false);
  const [copiedReport, setCopiedReport] = useState(false);

  // Explicit gated confirmation state for safe historical migration
  const [migrationApproved, setMigrationApproved] = useState(false);
  const [includeDuplicateReversals, setIncludeDuplicateReversals] = useState(false);
  const [isMigrating, setIsMigrating] = useState(false);
  const [migrationMessage, setMigrationMessage] = useState<string | null>(null);

  // Full chronological ledger with accurate running balances (never modified by UI filters)
  const annotatedLedger = useMemo(
    () => annotateCashTransactionsRunningBalance(allCashTransactions),
    [allCashTransactions]
  );

  // Single centralized source of truth for Fund Balance across all pages
  const unifiedBalance = useMemo(
    () =>
      computeUnifiedFundBalance({
        payments,
        expenses,
        cashTransactions: annotatedLedger,
        marriageAids,
        marriageAidDisbursements,
      }),
    [payments, expenses, annotatedLedger, marriageAids, marriageAidDisbursements]
  );

  const reconciliationReport = useMemo(() => {
    if (!canAudit || !showReconciliation) return null;
    return buildFinancialReconciliationReport({
      payments,
      expenses,
      cashTransactions: annotatedLedger,
      marriageAids,
      marriageAidDisbursements,
      yearConfigs,
    });
  }, [
    canAudit,
    showReconciliation,
    payments,
    expenses,
    annotatedLedger,
    marriageAids,
    marriageAidDisbursements,
    yearConfigs,
  ]);

  const migrationPlan = useMemo(() => {
    if (!reconciliationReport) return null;
    return planHistoricalCashMigration(reconciliationReport, {
      includeDuplicateReversals,
    });
  }, [reconciliationReport, includeDuplicateReversals]);

  useEffect(() => {
    setMigrationApproved(false);
  }, [reconciliationReport?.proposedActions.length]);

  const availableYears = useMemo(() => {
    const years = new Set<number>(yearConfigs.map((y) => y.year));
    for (const tx of annotatedLedger) {
      if (tx.year) years.add(tx.year);
    }
    return Array.from(years).sort((a, b) => b - a);
  }, [yearConfigs, annotatedLedger]);

  const filteredTransactions = useMemo(() => {
    if (!canAudit) return [];
    const q = search.trim().toLowerCase();
    return annotatedLedger.filter((tx) => {
      if (yearFilter !== 'all' && tx.year !== yearFilter) return false;
      if (directionFilter !== 'all' && tx.direction !== directionFilter) return false;
      if (categoryFilter !== 'all' && tx.category !== categoryFilter) return false;
      if (dateFrom && tx.date < dateFrom) return false;
      if (dateTo && tx.date > dateTo) return false;
      if (!q) return true;
      return (
        tx.description?.toLowerCase().includes(q) ||
        tx.sourceId?.toLowerCase().includes(q) ||
        tx.sourceRef?.toLowerCase().includes(q) ||
        tx.memberName?.toLowerCase().includes(q) ||
        tx.notes?.toLowerCase().includes(q)
      );
    });
  }, [
    canAudit,
    annotatedLedger,
    yearFilter,
    directionFilter,
    categoryFilter,
    dateFrom,
    dateTo,
    search,
  ]);

  const totalCount = filteredTransactions.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedTransactions = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredTransactions.slice(start, start + pageSize);
  }, [filteredTransactions, safePage, pageSize]);

  // Filtered summary (excluding Qittat from Fund totals)
  const filteredFundTransactions = useMemo(
    () =>
      filteredTransactions.filter(
        (t) => t.category !== 'qitta' && t.sourceType !== 'qitta'
      ),
    [filteredTransactions]
  );

  const totalIncomeFiltered = useMemo(
    () =>
      addCurrency(
        ...filteredFundTransactions
          .filter((t) => t.direction === 'income')
          .map((t) => t.amount)
      ),
    [filteredFundTransactions]
  );
  const totalExpenseFiltered = useMemo(
    () =>
      addCurrency(
        ...filteredFundTransactions
          .filter((t) => t.direction === 'expense')
          .map((t) => t.amount)
      ),
    [filteredFundTransactions]
  );
  const netFlowFiltered = subtractCurrency(totalIncomeFiltered, totalExpenseFiltered);

  if (!canAudit) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-8">
        <EmptyState
          icon={ShieldAlert}
          title="غير مصرح بالوصول إلى دفتر الحركات النقدية"
          description="صلاحية مراجعة دفتر الحركات النقدية الموحد محصورة بمدير الصندوق فقط."
        />
      </div>
    );
  }

  const handleRefresh = async () => {
    if (!onRefreshCashLedger || refreshing) return;
    setRefreshing(true);
    try {
      await onRefreshCashLedger();
    } finally {
      setRefreshing(false);
    }
  };

  const handleCopyReconciliationReport = async () => {
    if (!reconciliationReport) return;
    const r = reconciliationReport;
    const lines = [
      '=== تقرير المطابقة المالية ===',
      `1. الرصيد النقدي التراكمي الموحد للصندوق: ${r.balancesBySource.sourceTruthCumulative} ر.س`,
      `2. رصيد دفتر الحركات النقدية (cash_transactions): ${r.balancesBySource.cashLedgerCumulative} ر.س`,
      `3. صافي حركة سنة ${r.selectedYear} المختارة: ${r.balancesBySource.selectedYearNetFlow} ر.س`,
      `4. إجمالي الإيرادات الفعلية: ${r.revenueAudit.totalEffectivePayments} ر.س (${r.revenueAudit.effectivePaymentsCount} دفعة فعالة)`,
      `5. إجمالي المصروفات النشطة: ${r.expensesAudit.totalRecordedExpenses} ر.س (${r.expensesAudit.recordedExpensesCount} مصروف) | غير مرحّل: ${r.expensesAudit.unmigratedExpenses.length}`,
      `6. إجمالي معونات الزواج المصروفة فعلياً: ${r.marriageAidAudit.actualDisbursedFromVouchers} ر.س | غير مصروف/معلق: ${r.marriageAidAudit.undisbursedRemainingAmount} ر.س`,
      `7. الملاحظات:`,
      ...r.variances.reasons.map((msg) => `   - ${msg}`),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedReport(true);
      setTimeout(() => setCopiedReport(false), 2500);
    } catch {
      setCopiedReport(false);
    }
  };

  const handleConfirmHistoricalMigration = async () => {
    if (!migrationPlan || !onExecuteHistoricalMigration || !migrationApproved || isMigrating) {
      return;
    }
    if (migrationPlan.safeActions.length === 0) return;

    setIsMigrating(true);
    setMigrationMessage(null);
    try {
      const res = await onExecuteHistoricalMigration(migrationPlan.safeActions);
      if (res.ok) {
        setMigrationMessage(
          `تم ترحيل ${res.migratedCount ?? 0} قيد بنجاح وتخطي ${res.skippedCount ?? 0} قيد مرحّل مسبقاً.`
        );
        setMigrationApproved(false);
      } else {
        setMigrationMessage(res.error || 'تعذر تنفيذ الترحيل التاريخي.');
      }
    } finally {
      setIsMigrating(false);
    }
  };

  const handleExportExcel = () => {
    downloadReportExcel({
      filename: `دفتر-الحركات-النقدية-${getTodayIsoDate()}`,
      sheetName: 'دفتر الحركات النقدية',
      title: 'صندوق الإشراف (ذوي محسن) — دفتر الحركات النقدية الموحد',
      metaLines: [
        `تاريخ التصدير: ${getTodayIsoDate()}`,
        `الرصيد النقدي الحالي للصندوق: ${formatCurrency(unifiedBalance.currentBalance)}`,
        `إجمالي الإيرادات الفعلية: ${formatCurrency(unifiedBalance.totalActualIncome)}`,
        `إجمالي المصروفات الفعلية: ${formatCurrency(unifiedBalance.totalActualExpense)}`,
      ],
      summaryRows: [
        { label: 'الرصيد النقدي الحالي للصندوق', value: unifiedBalance.currentBalance },
        { label: 'رصيد دفتر الحركات النقدية', value: unifiedBalance.cashLedgerBalance },
        { label: 'إجمالي الداخل (المصفى)', value: totalIncomeFiltered },
        { label: 'إجمالي الخارج (المصفى)', value: totalExpenseFiltered },
      ],
      headers: [
        'النوع',
        'نوع القيد',
        'التصنيف',
        'الوصف',
        'المبلغ',
        'الرصيد الجاري',
        'التاريخ الفعلي',
        'وقت الإدخال',
        'السنة',
        'العضو',
        'المرجع',
        'مسجل بواسطة',
      ],
      rows: filteredTransactions.map((tx): (string | number)[] => [
        directionLabels[tx.direction],
        entryTypeLabels[tx.entryType ?? 'entry'] ?? 'قيد أساسي',
        getCategoryLabel(tx.category),
        tx.description ?? '—',
        tx.direction === 'income' ? tx.amount : -tx.amount,
        fromHalalas(tx.runningBalanceHalalas ?? 0),
        tx.date || '—',
        formatCashCreatedAtLabel(tx.createdAt),
        tx.year || 0,
        tx.memberName ?? '—',
        tx.sourceRef || tx.sourceId || '—',
        tx.recordedBy ?? '—',
      ]),
    });
  };

  const NO_MEMBER = '\u2014';

  const renderMobileCard = (tx: CashTransaction): React.ReactElement => {
    const isQitta = tx.category === 'qitta' || tx.sourceType === 'qitta';
    return (
      <div key={tx.id} className="p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <StatusIndicator
              label={directionLabels[tx.direction]}
              tone={tx.direction === 'income' ? 'success' : 'danger'}
            />
            {tx.entryType && tx.entryType !== 'entry' && (
              <StatusIndicator
                label={entryTypeLabels[tx.entryType] ?? tx.entryType}
                tone="warning"
              />
            )}
          </div>
          <span
            className={`font-bold tabular-nums ${
              tx.direction === 'income' ? 'text-[#127C51]' : 'text-[#B83838]'
            }`}
          >
            {tx.direction === 'income' ? '+' : '-'}
            {formatCurrency(tx.amount)}
          </span>
        </div>
        <div className="text-sm font-bold text-[#172B45] leading-snug">{tx.description}</div>
        <div className="grid grid-cols-1 min-[360px]:grid-cols-3 gap-2 p-2.5 rounded-xl bg-[#F8FAFC] text-xs tabular-nums">
          <div className="flex min-[360px]:block items-center justify-between">
            <div className="text-[#5A687A] text-[11px]">الرصيد الجاري</div>
            <div className="font-bold text-[#123B70]">
              {isQitta ? 'معزول (قطة)' : formatCurrency(fromHalalas(tx.runningBalanceHalalas ?? 0))}
            </div>
          </div>
          <div className="flex min-[360px]:block items-center justify-between">
            <div className="text-[#5A687A] text-[11px]">{getCategoryLabel(tx.category)}</div>
            <div className="font-bold text-[#172B45]">{tx.date}</div>
          </div>
          <div className="flex min-[360px]:block items-center justify-between">
            <div className="text-[#5A687A] text-[11px]">السنة</div>
            <div className="font-bold text-[#172B45]">{tx.year}</div>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#5A687A]">
          <span>{tx.memberName ?? NO_MEMBER}</span>
          <span>
            {getSourceTypeLabel(tx.sourceType)} · {tx.sourceRef || tx.sourceId?.slice(0, 14)}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setDetailTransaction(tx)}
          className="w-full min-h-[44px] rounded-xl bg-[#EAF3FC] hover:bg-[#2878C8] text-[#123B70] hover:text-white text-xs font-bold cursor-pointer inline-flex items-center justify-center gap-1.5 transition-colors active:scale-[0.98]"
        >
          <Eye className="w-4 h-4" />
          <span>التفاصيل</span>
        </button>
      </div>
    );
  };

  const renderTableRow = (tx: CashTransaction): React.ReactElement => {
    const isQitta = tx.category === 'qitta' || tx.sourceType === 'qitta';
    return (
      <tr key={tx.id} className="hover:bg-[#F8FAFC]">
        <td className="py-3.5 px-4 whitespace-nowrap">
          <div className="flex flex-col gap-1 items-start">
            <StatusIndicator
              label={directionLabels[tx.direction]}
              tone={tx.direction === 'income' ? 'success' : 'danger'}
            />
            {tx.entryType && tx.entryType !== 'entry' && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200">
                {entryTypeLabels[tx.entryType] ?? tx.entryType}
              </span>
            )}
          </div>
        </td>
        <td className="py-3.5 px-4 text-xs text-[#172B45] whitespace-nowrap">
          {getCategoryLabel(tx.category)}
        </td>
        <td
          className="py-3.5 px-4 text-xs text-[#172B45] max-w-[240px]"
          title={tx.description}
        >
          <div className="font-semibold line-clamp-2">{tx.description}</div>
        </td>
        <td className="py-3.5 px-4 font-bold tabular-nums whitespace-nowrap">
          <span className={tx.direction === 'income' ? 'text-[#127C51]' : 'text-[#B83838]'}>
            {tx.direction === 'income' ? '+' : '-'}
            {formatCurrency(tx.amount)}
          </span>
        </td>
        <td className="py-3.5 px-4 text-xs font-bold text-[#123B70] tabular-nums whitespace-nowrap">
          {isQitta ? 'معزول (قطة)' : formatCurrency(fromHalalas(tx.runningBalanceHalalas ?? 0))}
        </td>
        <td className="py-3.5 px-4 text-xs text-[#5A687A] tabular-nums whitespace-nowrap">
          <div className="font-semibold text-[#172B45]">{tx.date}</div>
          <div className="text-[10px] opacity-80">أُدخل: {formatCashCreatedAtLabel(tx.createdAt)}</div>
        </td>
        <td className="py-3.5 px-4 text-xs font-bold tabular-nums whitespace-nowrap">
          {tx.year}
        </td>
        <td className="py-3.5 px-4 text-xs text-[#5A687A] whitespace-nowrap">
          {tx.memberName ?? '\u2014'}
          {tx.groupName && <span className="block text-[11px]">{tx.groupName}</span>}
        </td>
        <td className="py-3.5 px-4 text-xs text-[#5A687A] whitespace-nowrap">
          <div>{getSourceTypeLabel(tx.sourceType)}</div>
          <div className="font-mono text-[10px] opacity-80">
            {tx.sourceRef || tx.sourceId?.slice(0, 18)}
          </div>
        </td>
        <td className="py-3.5 px-4 whitespace-nowrap text-center">
          <button
            type="button"
            onClick={() => setDetailTransaction(tx)}
            title="عرض التفاصيل"
            aria-label="عرض التفاصيل"
            className="w-9 h-9 rounded-lg inline-flex items-center justify-center text-[#2878C8] hover:bg-[#EAF3FC] transition-colors cursor-pointer"
          >
            <Eye className="w-4 h-4" />
          </button>
        </td>
      </tr>
    );
  };

  return (
    <div className="space-y-5 sm:space-y-6">
      <PageHeader
        title="دفتر الحركات النقدية الموحد"
        description="المصدر المركزي المعتمد لمتابعة كل ريال يدخل أو يخرج من الصندوق مع التسلسل الزمني للرصيد الجاري وربط كل قيد بمصدره."
        action={
          <div className="grid grid-cols-1 min-[340px]:grid-cols-2 sm:flex flex-wrap items-center gap-2 w-full sm:w-auto">
            {onRefreshCashLedger && (
              <button
                type="button"
                onClick={handleRefresh}
                disabled={refreshing}
                className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-white border border-slate-200 hover:border-[#2878C8] text-[#172B45] text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-4 h-4 text-[#2878C8] shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
                <span>تحديث</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowReconciliation((v) => !v)}
              className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
                showReconciliation
                  ? 'bg-[#123B70] border-[#123B70] text-white'
                  : 'bg-[#EAF3FC] border-[#2878C8]/30 hover:border-[#2878C8] text-[#123B70]'
              }`}
            >
              <Scale className="w-4 h-4 shrink-0" />
              <span className="truncate">
                {showReconciliation ? 'إخفاء تقرير المطابقة' : 'تقرير المطابقة والترحيل'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-white border border-slate-200 hover:border-[#2878C8] text-[#172B45] text-xs font-semibold transition-colors cursor-pointer"
            >
              <Printer className="w-4 h-4 text-[#2878C8] shrink-0" />
              <span className="truncate">طباعة</span>
            </button>
            <button
              type="button"
              onClick={handleExportExcel}
              className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-[#16A36A] hover:bg-[#127C51] text-white text-xs font-semibold transition-colors cursor-pointer"
            >
              <FileSpreadsheet className="w-4 h-4 shrink-0" />
              <span className="truncate">تصدير Excel</span>
            </button>
          </div>
        }
      />

      {/* Financial Reconciliation & Gated Safe Migration Panel */}
      {showReconciliation && reconciliationReport && (
        <div className="bg-white rounded-2xl border border-[#2878C8]/35 p-4 sm:p-6 shadow-[0_2px_10px_rgba(18,59,112,0.06)] space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Scale className="w-5 h-5 text-[#2878C8]" />
                <h2 className="text-base sm:text-lg font-bold text-[#123B70]">
                  تقرير المطابقة المالية الشامل وخطة الترحيل الآمن
                </h2>
              </div>
              <p className="text-xs text-[#5A687A]">
                مراجعة شاملة لجميع الإيرادات والمصروفات ومعونات الزواج — لا يتم تنفيذ أي ترحيل إلا بعد موافقتك الصريحة أدناه.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <StatusIndicator
                label={reconciliationReport.isHealthyAndSynced ? 'جميع المصادر متطابقة' : 'توجد سجلات تحتاج ترحيل/مطابقة'}
                tone={reconciliationReport.isHealthyAndSynced ? 'success' : 'warning'}
              />
              <button
                type="button"
                onClick={handleCopyReconciliationReport}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3 rounded-xl bg-[#EAF3FC] hover:bg-[#DCEBFA] text-[#123B70] text-xs font-bold cursor-pointer"
              >
                {copiedReport ? <Check className="w-4 h-4 text-[#127C51]" /> : <Copy className="w-4 h-4" />}
                <span>{copiedReport ? 'تم نسخ التقرير' : 'نسخ التقرير النصي'}</span>
              </button>
            </div>
          </div>

          {/* 1. Balances by Source */}
          <div className="space-y-2.5">
            <h3 className="text-xs font-bold text-[#172B45]">1. مطابقة الرصيد الحالي للصندوق:</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
              <div className="p-3.5 rounded-xl bg-[#EAF3FC] border border-[#2878C8]/30">
                <div className="text-[11px] font-semibold text-[#123B70]">الرصيد التراكمي المعتمد (الموحد)</div>
                <div className="text-base font-extrabold text-[#123B70] tabular-nums mt-1">
                  {formatCurrency(reconciliationReport.balancesBySource.sourceTruthCumulative)}
                </div>
                <div className="text-[11px] text-[#5A687A] mt-0.5">الإيرادات الفعلية − المصروفات النشطة − المعونات المصروفة</div>
              </div>
              <div className="p-3.5 rounded-xl bg-[#F8FAFC] border border-slate-200">
                <div className="text-[11px] font-semibold text-[#5A687A]">دفتر الحركات النقدية (cash_transactions)</div>
                <div className="text-base font-extrabold text-[#172B45] tabular-nums mt-1">
                  {formatCurrency(reconciliationReport.balancesBySource.cashLedgerCumulative)}
                </div>
                <div className="text-[11px] text-[#5A687A] mt-0.5">صافي القيود المسجلة حالياً في الدفتر</div>
              </div>
              <div className="p-3.5 rounded-xl bg-[#F8FAFC] border border-slate-200">
                <div className="text-[11px] font-semibold text-[#5A687A]">معونة الزواج والمصروفات (الموحدة)</div>
                <div className="text-base font-extrabold text-[#127C51] tabular-nums mt-1">
                  {formatCurrency(reconciliationReport.balancesBySource.currentLiquidityFormula)}
                </div>
                <div className="text-[11px] text-[#5A687A] mt-0.5">متطابق 100% مع الرصيد الموحد</div>
              </div>
              <div className="p-3.5 rounded-xl bg-[#F8FAFC] border border-slate-200">
                <div className="text-[11px] font-semibold text-[#5A687A]">
                  صافي حركة سنة {reconciliationReport.selectedYear} فقط
                </div>
                <div
                  className={`text-base font-extrabold tabular-nums mt-1 ${
                    reconciliationReport.balancesBySource.selectedYearNetFlow < 0
                      ? 'text-[#B83838]'
                      : 'text-[#123B70]'
                  }`}
                >
                  {formatCurrency(reconciliationReport.balancesBySource.selectedYearNetFlow)}
                </div>
                <div className="text-[11px] text-[#5A687A] mt-0.5">مؤشر سنوي مستقل</div>
              </div>
            </div>
          </div>

          {/* 2, 3, 4. Totals Summary */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3.5">
            <div className="p-4 rounded-xl border border-slate-200 space-y-2 text-xs">
              <div className="font-bold text-[#127C51]">2. إجمالي الإيرادات الفعلية</div>
              <div className="text-base font-extrabold tabular-nums text-[#172B45]">
                {formatCurrency(reconciliationReport.revenueAudit.totalEffectivePayments)}
              </div>
              <div className="text-[#5A687A]">
                {reconciliationReport.revenueAudit.effectivePaymentsCount} دفعة فعالة (مستبعد {reconciliationReport.revenueAudit.reversedPaymentsCount} معكوس)
              </div>
              <div className="text-[11px] text-[#5A687A] pt-1 border-t border-slate-100">
                دفعات غير مرحلة للدفتر: <strong className="tabular-nums">{reconciliationReport.revenueAudit.unmigratedPayments.length}</strong>
              </div>
            </div>

            <div className="p-4 rounded-xl border border-slate-200 space-y-2 text-xs">
              <div className="font-bold text-[#B83838]">3. إجمالي المصروفات النشطة</div>
              <div className="text-base font-extrabold tabular-nums text-[#172B45]">
                {formatCurrency(reconciliationReport.expensesAudit.totalRecordedExpenses)}
              </div>
              <div className="text-[#5A687A]">
                مرحّل: {reconciliationReport.expensesAudit.migratedExpensesCount} · غير مرحّل: {reconciliationReport.expensesAudit.unmigratedExpenses.length}
              </div>
              <div className="text-[11px] text-[#5A687A] pt-1 border-t border-slate-100">
                مكررة: {reconciliationReport.expensesAudit.duplicateExpenseCashTxs.length} · فروقات تعديل: {reconciliationReport.expensesAudit.amountMismatchedExpenses.length}
              </div>
            </div>

            <div className="p-4 rounded-xl border border-slate-200 space-y-2 text-xs">
              <div className="font-bold text-[#123B70]">4. معونات الزواج المصروفة فعلياً</div>
              <div className="text-base font-extrabold tabular-nums text-[#172B45]">
                {formatCurrency(reconciliationReport.marriageAidAudit.actualDisbursedFromVouchers)}
              </div>
              <div className="text-[#5A687A]">
                {reconciliationReport.marriageAidAudit.activeVouchersCount} سند صرف فعلي ({reconciliationReport.marriageAidAudit.reversedVouchersCount} معكوس)
              </div>
              <div className="text-[11px] text-[#5A687A] pt-1 border-t border-slate-100">
                متبقي معتمد غير مصروف (لا يُخصم): <strong className="tabular-nums">{formatCurrency(reconciliationReport.marriageAidAudit.undisbursedRemainingAmount)}</strong>
              </div>
            </div>
          </div>

          {/* Variances list */}
          <div className="p-4 rounded-xl bg-[#FFFBEB] border border-[#E99A35]/35 space-y-2 text-xs">
            <div className="font-bold text-[#8A530B]">تفاصيل المطابقة والفروقات:</div>
            <ul className="space-y-1 text-[#172B45] list-disc pr-4 leading-relaxed">
              {reconciliationReport.variances.reasons.map((reason, idx) => (
                <li key={idx}>{reason}</li>
              ))}
            </ul>
          </div>

          {/* Proposed Actions & Gated Safe Migration Execution */}
          {migrationPlan && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-bold text-[#172B45]">
                  خطة الترحيل الآمن ({reconciliationReport.proposedActions.length} عملية مقترحة — بدون حذف أي سجل)
                </h3>
                <span className="text-[11px] text-[#5A687A]">
                  ترحيل آمن: {migrationPlan.safeActions.length} · للمراجعة اليدوية: {migrationPlan.flaggedOrphans.length}
                </span>
              </div>

              {reconciliationReport.proposedActions.length === 0 ? (
                <div className="p-3.5 rounded-xl bg-[#16A36A]/10 border border-[#16A36A]/25 text-xs font-semibold text-[#127C51]">
                  دفتر الحركات النقدية متطابق تماماً مع جميع المصادر الأصلية ولا يحتاج أي ترحيل.
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto border border-slate-200 rounded-xl">
                    <table className="w-full text-right border-collapse text-xs">
                      <thead>
                        <tr className="bg-[#F8FAFC] border-b border-slate-200 text-[#5A687A]">
                          <th className="py-2.5 px-3">نوع العملية</th>
                          <th className="py-2.5 px-3">المرجع الأصلي</th>
                          <th className="py-2.5 px-3">التاريخ الأصلي</th>
                          <th className="py-2.5 px-3">الأثر النقدي</th>
                          <th className="py-2.5 px-3">الوصف</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {reconciliationReport.proposedActions.map((act) => (
                          <tr
                            key={act.id}
                            className={
                              act.actionType === 'MANUAL_REVIEW_ORPHAN'
                                ? 'bg-amber-50/50'
                                : 'hover:bg-[#F8FAFC]'
                            }
                          >
                            <td className="py-2.5 px-3 font-semibold text-[#123B70] whitespace-nowrap">
                              {act.actionLabel}
                            </td>
                            <td className="py-2.5 px-3 font-mono text-[11px] whitespace-nowrap">
                              {act.originalRef}
                            </td>
                            <td className="py-2.5 px-3 tabular-nums whitespace-nowrap">
                              {act.originalDate}
                            </td>
                            <td
                              className={`py-2.5 px-3 font-bold tabular-nums whitespace-nowrap ${
                                act.direction === 'income' ? 'text-[#127C51]' : 'text-[#B83838]'
                              }`}
                            >
                              {act.direction === 'income' ? '+' : '-'}
                              {formatCurrency(act.amount)}
                            </td>
                            <td className="py-2.5 px-3 text-[#5A687A]">{act.description}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Gated Approval Execution Box */}
                  {onExecuteHistoricalMigration && (
                    <div className="p-4 rounded-xl bg-[#F8FAFC] border border-[#2878C8]/30 space-y-3 text-xs">
                      <div className="flex items-center gap-2 font-bold text-[#123B70]">
                        <ShieldCheck className="w-4 h-4 text-[#2878C8]" />
                        <span>اعتماد وتنفيذ الترحيل الآمن للسجلات التاريخية (بموافقة مدير الصندوق فقط)</span>
                      </div>

                      {migrationPlan.duplicateReversalActions.length > 0 && (
                        <label className="flex items-center gap-2 text-[#172B45] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={includeDuplicateReversals}
                            onChange={(e) => setIncludeDuplicateReversals(e.target.checked)}
                            className="w-4 h-4 accent-[#2878C8]"
                          />
                          <span>
                            تضمين قيود عكس التكرار المؤكدة ({migrationPlan.duplicateReversalActions.length} قيد)
                          </span>
                        </label>
                      )}

                      <label className="flex items-start gap-2.5 text-[#172B45] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={migrationApproved}
                          onChange={(e) => setMigrationApproved(e.target.checked)}
                          className="w-4 h-4 mt-0.5 accent-[#127C51]"
                        />
                        <span className="leading-relaxed">
                          راجعت التقرير أعلاه وأعتمد ترحيل{' '}
                          <strong>{migrationPlan.safeActions.length}</strong> عملية آمنة إلى دفتر الحركات النقدية مع الحفاظ على التواريخ والمعرفات الأصلية ومنع التكرار، ودون المساس بأي قيد يتيم أو حذفه.
                        </span>
                      </label>

                      {migrationMessage && (
                        <div className="p-2.5 rounded-lg bg-[#EAF3FC] text-[#123B70] font-semibold">
                          {migrationMessage}
                        </div>
                      )}

                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={handleConfirmHistoricalMigration}
                          disabled={
                            !migrationApproved ||
                            isMigrating ||
                            migrationPlan.safeActions.length === 0
                          }
                          className="min-h-[44px] px-5 rounded-xl bg-[#127C51] hover:bg-[#0e6440] text-white font-bold inline-flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer"
                        >
                          {isMigrating ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <ArrowRightLeft className="w-4 h-4" />
                          )}
                          <span>تنفيذ الترحيل الآمن الآن ({migrationPlan.safeActions.length})</span>
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Unified Balance Summary Cards */}
      <div className="grid grid-cols-1 min-[420px]:grid-cols-2 xl:grid-cols-4 gap-3.5 sm:gap-4">
        <StatCard
          title="الرصيد النقدي الحالي للصندوق"
          value={formatCurrency(unifiedBalance.currentBalance)}
          subtitle={
            unifiedBalance.cashLedgerSynced
              ? 'متطابق 100% في جميع الصفحات'
              : `فرق لم يُرحّل بعد للدفتر: ${formatCurrency(unifiedBalance.unmigratedGap)}`
          }
          icon={Wallet}
          accent={unifiedBalance.currentBalance >= 0 ? 'royal' : 'red'}
        />
        <StatCard
          title="إجمالي الإيرادات الفعلية"
          value={formatCurrency(unifiedBalance.totalActualIncome)}
          subtitle="الاشتراكات ورسوم التأسيس المحصلة"
          icon={TrendingUp}
          accent="green"
        />
        <StatCard
          title="إجمالي المصروفات الفعلية"
          value={formatCurrency(unifiedBalance.totalActualExpense)}
          subtitle={`مصروفات: ${formatCurrency(unifiedBalance.totalActiveExpenses)} · معونات زواج: ${formatCurrency(unifiedBalance.totalMarriageAidDisbursed)}`}
          icon={TrendingDown}
          accent="red"
        />
        <StatCard
          title="رصيد دفتر الحركات النقدية"
          value={formatCurrency(unifiedBalance.cashLedgerBalance)}
          subtitle={
            unifiedBalance.cashLedgerQittaExcludedCount > 0
              ? `مستبعد ${unifiedBalance.cashLedgerQittaExcludedCount} حركة قطة معزولة`
              : 'صافي القيود المسجلة بالدفتر'
          }
          icon={BookOpen}
          accent={unifiedBalance.cashLedgerSynced ? 'green' : 'amber'}
        />
      </div>

      {/* Filters Toolbar */}
      <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-[0_1px_3px_rgba(18,59,112,0.04)] space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-bold text-[#123B70]">
            <Filter className="w-4 h-4 text-[#2878C8]" />
            <span>البحث والتصفية</span>
          </div>
          <span className="text-[11px] text-[#5A687A]">
            الرصيد التراكمي للصندوق لا يتغير بالتصفية، ويتم عرض صافي الحركات المصفاة أدناه
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
          <div className="relative sm:col-span-2 lg:col-span-2">
            <Search className="w-4 h-4 text-[#5A687A] absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="بحث بالوصف، رقم العملية، العضو، الملاحظات..."
              className="w-full h-11 pr-10 pl-10 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm focus:bg-white focus:outline-none focus:border-[#2878C8]"
            />
            {search && (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setPage(1);
                }}
                aria-label="مسح البحث"
                className="absolute left-1.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-lg flex items-center justify-center text-[#5A687A] hover:bg-slate-200/70 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <select
            value={yearFilter}
            onChange={(e) => {
              setYearFilter(e.target.value === 'all' ? 'all' : Number(e.target.value));
              setPage(1);
            }}
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm font-medium focus:outline-none focus:border-[#2878C8]"
          >
            <option value="all">جميع السنوات</option>
            {availableYears.map((y) => (
              <option key={y} value={y}>
                سنة {y}
              </option>
            ))}
          </select>

          <select
            value={directionFilter}
            onChange={(e) => {
              setDirectionFilter(e.target.value as 'all' | CashTransactionDirection);
              setPage(1);
            }}
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm font-medium focus:outline-none focus:border-[#2878C8]"
          >
            <option value="all">جميع الحركات</option>
            <option value="income">داخل (إيراد)</option>
            <option value="expense">خارج (مصروف)</option>
          </select>

          <select
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value as 'all' | CashTransactionCategory);
              setPage(1);
            }}
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm font-medium focus:outline-none focus:border-[#2878C8] sm:col-span-2 lg:col-span-2"
          >
            <option value="all">جميع التصنيفات</option>
            {CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>

          <div className="sm:col-span-1 lg:col-span-3">
            <label className="block text-[11px] font-bold text-[#5A687A] mb-1">من تاريخ</label>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value);
                setPage(1);
              }}
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm tabular-nums focus:outline-none focus:border-[#2878C8]"
            />
          </div>
          <div className="sm:col-span-1 lg:col-span-3">
            <label className="block text-[11px] font-bold text-[#5A687A] mb-1">إلى تاريخ</label>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => {
                setDateTo(e.target.value);
                setPage(1);
              }}
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm tabular-nums focus:outline-none focus:border-[#2878C8]"
            />
          </div>
        </div>

        {/* Filtered Summary */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-100">
          <div className="p-3 rounded-xl bg-[#EAF3FC] border border-[#4A90D9]/30 flex flex-col justify-between">
            <div className="text-xs text-[#123B70] font-medium">إجمالي الداخل (مصفى، بدون القطات)</div>
            <div className="text-base font-bold text-[#127C51] mt-1 tabular-nums">
              {formatCurrency(totalIncomeFiltered)}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#FDF2F2] border border-[#DC5555]/30 flex flex-col justify-between">
            <div className="text-xs text-[#B83838] font-medium">إجمالي الخارج (مصفى، بدون القطات)</div>
            <div className="text-base font-bold text-[#B83838] mt-1 tabular-nums">
              {formatCurrency(totalExpenseFiltered)}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#F8FAFC] border border-slate-200/80 flex flex-col justify-between">
            <div className="text-xs text-[#5A687A] font-medium">صافي حركة التصفية الحالية</div>
            <div
              className={`text-base font-bold mt-1 tabular-nums ${
                netFlowFiltered >= 0 ? 'text-[#127C51]' : 'text-[#B83838]'
              }`}
            >
              {formatCurrency(netFlowFiltered)}
            </div>
          </div>
        </div>
      </div>

      {/* Transactions Table */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-[0_1px_3px_rgba(18,59,112,0.04)] overflow-hidden">
        {paginatedTransactions.length === 0 ? (
          <div className="p-6">
            <EmptyState
              icon={BookOpen}
              title="لا توجد حركات نقدية مطابقة"
              description="جرّب تغيير معايير التصفية أو النطاق الزمني لعرض الحركات النقدية."
            />
          </div>
        ) : (
          <div>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-right border-collapse">
                <thead>
                  <tr className="bg-[#F8FAFC] border-b border-slate-200 text-xs font-bold text-[#5A687A]">
                    <th className="py-3.5 px-4">النوع</th>
                    <th className="py-3.5 px-4">التصنيف</th>
                    <th className="py-3.5 px-4">الوصف / المصدر</th>
                    <th className="py-3.5 px-4">المبلغ</th>
                    <th className="py-3.5 px-4">الرصيد الجاري</th>
                    <th className="py-3.5 px-4">التاريخ الفعلي</th>
                    <th className="py-3.5 px-4">السنة</th>
                    <th className="py-3.5 px-4">العضو / المجموعة</th>
                    <th className="py-3.5 px-4">العملية الأصلية</th>
                    <th className="py-3.5 px-4 text-center">إجراءات</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {paginatedTransactions.map(renderTableRow)}
                </tbody>
              </table>
            </div>

            {/* Mobile Cards */}
            <div className="md:hidden divide-y divide-slate-100">
              {paginatedTransactions.map(renderMobileCard)}
            </div>

            {/* Pagination */}
            <div className="px-4 py-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-[#5A687A] tabular-nums">
                عرض {(safePage - 1) * pageSize + 1} – {Math.min(safePage * pageSize, totalCount)} من{' '}
                {totalCount} حركة
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={safePage <= 1}
                  aria-label="الصفحة السابقة"
                  className="min-h-[44px] min-w-[44px] px-3 rounded-xl border border-slate-200 inline-flex items-center justify-center text-sm font-semibold disabled:opacity-50 cursor-pointer"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
                <span className="text-sm font-bold text-[#172B45] min-w-[3.5rem] text-center tabular-nums">
                  {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={safePage >= totalPages}
                  aria-label="الصفحة التالية"
                  className="min-h-[44px] min-w-[44px] px-3 rounded-xl border border-slate-200 inline-flex items-center justify-center text-sm font-semibold disabled:opacity-50 cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Detail Modal */}
      <Modal
        isOpen={Boolean(detailTransaction)}
        onClose={() => setDetailTransaction(null)}
        title="تفاصيل الحركة النقدية"
        subtitle={detailTransaction?.description}
        size="md"
      >
        {detailTransaction && (
          <div className="space-y-4 text-xs">
            <div className="p-4 rounded-xl bg-[#F8FAFC] border border-slate-200/80 space-y-2.5">
              <div className="flex flex-wrap justify-between items-center gap-2">
                <span className="text-[#5A687A]">النوع:</span>
                <div className="flex items-center gap-2">
                  <StatusIndicator
                    label={directionLabels[detailTransaction.direction]}
                    tone={detailTransaction.direction === 'income' ? 'success' : 'danger'}
                  />
                  {detailTransaction.entryType && (
                    <StatusIndicator
                      label={entryTypeLabels[detailTransaction.entryType] ?? detailTransaction.entryType}
                      tone={detailTransaction.entryType === 'entry' ? 'info' : 'warning'}
                    />
                  )}
                </div>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">التصنيف:</span>
                <strong>{getCategoryLabel(detailTransaction.category)}</strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">المبلغ:</span>
                <strong
                  className={`tabular-nums ${
                    detailTransaction.direction === 'income' ? 'text-[#127C51]' : 'text-[#B83838]'
                  }`}
                >
                  {detailTransaction.direction === 'income' ? '+' : '-'}
                  {formatCurrency(detailTransaction.amount)}
                </strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">الرصيد الجاري بعد الحركة:</span>
                <strong className="tabular-nums">
                  {detailTransaction.category === 'qitta' || detailTransaction.sourceType === 'qitta'
                    ? 'معزول عن الصندوق (قطة)'
                    : formatCurrency(fromHalalas(detailTransaction.runningBalanceHalalas ?? 0))}
                </strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">التاريخ المالي الفعلي:</span>
                <strong className="tabular-nums">{detailTransaction.date}</strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">وقت التسجيل بالنظام:</span>
                <strong className="tabular-nums">{formatCashCreatedAtLabel(detailTransaction.createdAt)}</strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">السنة المالية:</span>
                <strong className="tabular-nums">{detailTransaction.year}</strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">العملية الأصلية:</span>
                <strong>
                  {getSourceTypeLabel(detailTransaction.sourceType)}
                  {detailTransaction.sourceRef ? ` (${detailTransaction.sourceRef})` : ''}
                </strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A] shrink-0">معرف العملية:</span>
                <strong className="font-mono text-[11px] break-all text-left">
                  {detailTransaction.sourceId}
                </strong>
              </div>
              {detailTransaction.memberName && (
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-[#5A687A]">العضو:</span>
                  <strong>{detailTransaction.memberName}</strong>
                </div>
              )}
              {detailTransaction.groupName && (
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-[#5A687A]">المجموعة:</span>
                  <strong>{detailTransaction.groupName}</strong>
                </div>
              )}
              {detailTransaction.recordedBy && (
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-[#5A687A]">مسجل بواسطة:</span>
                  <strong>{detailTransaction.recordedBy}</strong>
                </div>
              )}
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A] shrink-0">مفتاح منع التكرار:</span>
                <strong className="font-mono text-[11px] text-[#5A687A] break-all text-left">
                  {detailTransaction.idempotencyKey}
                </strong>
              </div>
            </div>

            {detailTransaction.notes && (
              <div>
                <div className="text-xs font-bold text-[#172B45] mb-1">ملاحظات:</div>
                <p className="p-3 rounded-xl border border-slate-200 text-[#5A687A] leading-relaxed">
                  {detailTransaction.notes}
                </p>
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setDetailTransaction(null)}
                className="w-full sm:w-auto min-h-[44px] px-5 rounded-xl bg-[#2878C8] hover:bg-[#123B70] text-white font-bold cursor-pointer inline-flex items-center justify-center"
              >
                إغلاق
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}