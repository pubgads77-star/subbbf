import React, { useMemo, useState } from 'react';
import {
  Plus,
  Wallet,
  Calendar,
  FileSpreadsheet,
  Landmark,
  Search,
  Eye,
  Pencil,
  AlertTriangle,
  X,
  RotateCcw,
  ShieldAlert,
  Link2,
  Loader2,
} from 'lucide-react';
import {
  Expense,
  ExpenseCategory,
  ExpenseStatus,
  MarriageAid,
  MarriageAidDisbursement,
  PaymentRecord,
  SystemUser,
  YearConfig,
  CashTransaction,
} from '../types';
import { EmptyState, Modal, PageHeader, StatCard, StatusIndicator } from '../components/ui/SharedUI';
import { ExpenseCategoryChart } from '../components/charts/DashboardCharts';
import {
  ARABIC_MONTHS,
  addCurrency,
  formatCurrency,
  fromHalalas,
  getDefaultActiveYear,
  getTodayIsoDate,
  subtractCurrency,
  toHalalas,
} from '../utils/formatters';
import {
  computeUnifiedFundBalance,
  formatCashCreatedAtLabel,
  isActiveExpense,
  isExpenseReversed,
} from '../utils/fundBalance';
import { isFundManager } from '../services/rbac';

const CATEGORIES: ExpenseCategory[] = [
  'ضيافة ومناسبات',
  'مساعدات عاجلة',
  'تشغيل وإدارة',
  'صيانة ومرافق',
  'دعم أسري',
];

export function ExpensesPage({
  expenses,
  payments,
  cashTransactions,
  marriageAids = [],
  marriageAidDisbursements = [],
  yearConfigs,
  currentUser,
  onAddExpense,
  onUpdateExpense,
  onReverseExpense,
}: {
  expenses: Expense[];
  payments: PaymentRecord[];
  cashTransactions: CashTransaction[];
  marriageAids?: MarriageAid[];
  marriageAidDisbursements?: MarriageAidDisbursement[];
  yearConfigs: YearConfig[];
  currentUser: SystemUser;
  onAddExpense: (
    expense: Omit<
      Expense,
      'id' | 'operationNumber' | 'balanceBefore' | 'balanceAfter' | 'recordedBy'
    > & { idempotencyKey?: string }
  ) => Promise<{ ok: boolean; error?: string }> | void;
  onUpdateExpense: (
    expense: Expense & { editReason?: string }
  ) => Promise<{ ok: boolean; error?: string }> | void;
  onReverseExpense?: (params: {
    expenseId: string;
    reason: string;
  }) => Promise<{ ok: boolean; error?: string }>;
}) {
  const canManageExpenses = isFundManager(currentUser);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null);
  const [detailExpense, setDetailExpense] = useState<Expense | null>(null);
  const [reversingExpense, setReversingExpense] = useState<Expense | null>(null);

  const [search, setSearch] = useState('');
  const [yearFilter, setYearFilter] = useState<string>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | ExpenseCategory>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | ExpenseStatus>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sortBy, setSortBy] = useState<'newest' | 'oldest' | 'highest'>('newest');

  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState(500);
  const [date, setDate] = useState(getTodayIsoDate());
  const [year, setYear] = useState<number>(() => getDefaultActiveYear(yearConfigs));
  const [category, setCategory] = useState<ExpenseCategory>('ضيافة ومناسبات');
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [editReason, setEditReason] = useState('');
  const [submissionIdempotencyKey, setSubmissionIdempotencyKey] = useState('');
  const [formError, setFormError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [reversalReason, setReversalReason] = useState('');
  const [reversalError, setReversalError] = useState('');
  const [isReversing, setIsReversing] = useState(false);

  // Single centralized source of truth for cumulative fund balance across all pages
  const unifiedFund = useMemo(
    () =>
      computeUnifiedFundBalance({
        payments,
        expenses,
        cashTransactions,
        marriageAids,
        marriageAidDisbursements,
      }),
    [payments, expenses, cashTransactions, marriageAids, marriageAidDisbursements]
  );

  const totalRevenue = unifiedFund.totalActualIncome;
  const marriageAidOutflowTotal = unifiedFund.totalMarriageAidDisbursed;
  const currentFundBalance = unifiedFund.currentBalance;

  const cashTxByExpenseId = useMemo(() => {
    const map = new Map<string, CashTransaction>();
    for (const tx of cashTransactions) {
      if ((tx.category === 'general_expense' || tx.sourceType === 'general_expense') && tx.sourceId && tx.entryType !== 'reversal') {
        map.set(tx.sourceId, tx);
      }
    }
    return map;
  }, [cashTransactions]);

  const currentMonthPrefix = getTodayIsoDate().slice(0, 7);
  const currentMonthIdx = Number(currentMonthPrefix.slice(5, 7)) - 1;
  const currentMonthLabel = `${ARABIC_MONTHS[currentMonthIdx] ?? ''} ${currentMonthPrefix.slice(0, 4)}`;

  const filteredExpenses = useMemo(() => {
    if (!canManageExpenses) return [];
    const q = search.trim().toLowerCase();
    const list = expenses.filter((e) => {
      const matchSearch =
        !q ||
        e.title.toLowerCase().includes(q) ||
        e.reason.toLowerCase().includes(q) ||
        e.operationNumber.toLowerCase().includes(q) ||
        (e.recordedBy || '').toLowerCase().includes(q);
      const matchYear = yearFilter === 'all' || e.year === Number(yearFilter);
      const matchCategory = categoryFilter === 'all' || e.category === categoryFilter;
      const expStatus: ExpenseStatus = isExpenseReversed(e) ? 'معكوس' : 'نشط';
      const matchStatus = statusFilter === 'all' || expStatus === statusFilter;
      const matchFrom = !dateFrom || (e.date && e.date >= dateFrom);
      const matchTo = !dateTo || (e.date && e.date <= dateTo);
      return matchSearch && matchYear && matchCategory && matchStatus && matchFrom && matchTo;
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'highest') return toHalalas(b.amount) - toHalalas(a.amount);
      if (sortBy === 'oldest') return a.date.localeCompare(b.date);
      const dateCmp = b.date.localeCompare(a.date);
      if (dateCmp !== 0) return dateCmp;
      return (b.operationNumber || '').localeCompare(a.operationNumber || '');
    });
  }, [expenses, canManageExpenses, search, yearFilter, categoryFilter, statusFilter, dateFrom, dateTo, sortBy]);

  const activeFilteredExpenses = useMemo(
    () => filteredExpenses.filter(isActiveExpense),
    [filteredExpenses]
  );

  const filteredExpensesTotal = useMemo(
    () => addCurrency(...activeFilteredExpenses.map((e) => e.amount)),
    [activeFilteredExpenses]
  );

  const monthExpenses = useMemo(
    () =>
      addCurrency(
        ...activeFilteredExpenses
          .filter((e) => e.date.startsWith(currentMonthPrefix))
          .map((e) => e.amount)
      ),
    [activeFilteredExpenses, currentMonthPrefix]
  );

  const categoryTotals = useMemo(
    () =>
      CATEGORIES.map((cat) => ({
        category: cat,
        amount: addCurrency(
          ...activeFilteredExpenses.filter((e) => e.category === cat).map((e) => e.amount)
        ),
      })).filter((c) => c.amount > 0),
    [activeFilteredExpenses]
  );

  if (!canManageExpenses) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-8">
        <EmptyState
          icon={ShieldAlert}
          title="غير مصرح بالوصول إلى المصروفات"
          description="صلاحية عرض وإدارة مصروفات الصندوق محصورة بمدير الصندوق فقط."
        />
      </div>
    );
  }

  const openAddModal = () => {
    setEditingExpense(null);
    setTitle('');
    setAmount(500);
    setDate(getTodayIsoDate());
    setYear(getDefaultActiveYear(yearConfigs));
    setCategory('ضيافة ومناسبات');
    setReason('');
    setNotes('');
    setEditReason('');
    setSubmissionIdempotencyKey(`exp_ui_${crypto.randomUUID()}`);
    setFormError('');
    setModalOpen(true);
  };

  const openEditModal = (exp: Expense) => {
    if (isExpenseReversed(exp)) return;
    setEditingExpense(exp);
    setTitle(exp.title);
    setAmount(exp.amount);
    setDate(exp.date);
    setYear(exp.year);
    setCategory(exp.category);
    setReason(exp.reason);
    setNotes(exp.notes);
    setEditReason('');
    setSubmissionIdempotencyKey('');
    setFormError('');
    setModalOpen(true);
  };

  const openReverseModal = (exp: Expense) => {
    if (isExpenseReversed(exp)) return;
    setReversingExpense(exp);
    setReversalReason('');
    setReversalError('');
  };

  const safeAmount = Number.isFinite(amount) ? amount : 0;

  const projectedBalanceAfter = editingExpense
    ? subtractCurrency(addCurrency(currentFundBalance, editingExpense.amount), safeAmount)
    : subtractCurrency(currentFundBalance, safeAmount);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setFormError('');
    if (!title.trim()) {
      setFormError('يرجى إدخال اسم المصروف.');
      return;
    }
    if (toHalalas(safeAmount) <= 0) {
      setFormError('يجب إدخال مبلغ مصروف أكبر من صفر.');
      return;
    }
    if (!date) {
      setFormError('يرجى تحديد تاريخ الصرف.');
      return;
    }
    if (editingExpense && editReason.trim().length < 2) {
      setFormError('يرجى إدخال سبب التعديل لتوثيقه في سجل التدقيق.');
      return;
    }

    setIsSubmitting(true);
    try {
      if (editingExpense) {
        const res = await onUpdateExpense({
          ...editingExpense,
          title: title.trim(),
          amount: fromHalalas(toHalalas(safeAmount)),
          date,
          year,
          category,
          reason: reason.trim() || title.trim(),
          notes: notes.trim() || 'تم الصرف بموجب سند معتمد.',
          editReason: editReason.trim(),
        });
        if (res && !res.ok) {
          setFormError(res.error || 'فشل تعديل المصروف.');
          return;
        }
      } else {
        const res = await onAddExpense({
          title: title.trim(),
          amount: fromHalalas(toHalalas(safeAmount)),
          date,
          year,
          category,
          reason: reason.trim() || title.trim(),
          notes: notes.trim() || 'تم الصرف بموجب سند معتمد.',
          idempotencyKey: submissionIdempotencyKey || `exp_ui_${crypto.randomUUID()}`,
        });
        if (res && !res.ok) {
          setFormError(res.error || 'فشل تسجيل المصروف.');
          return;
        }
      }
      setModalOpen(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmReverse = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reversingExpense || !onReverseExpense || isReversing) return;
    setReversalError('');
    if (reversalReason.trim().length < 3) {
      setReversalError('يرجى كتابة سبب واضح لعكس وإلغاء المصروف (3 أحرف على الأقل).');
      return;
    }

    setIsReversing(true);
    try {
      const res = await onReverseExpense({
        expenseId: reversingExpense.id,
        reason: reversalReason.trim(),
      });
      if (!res.ok) {
        setReversalError(res.error || 'تعذر تنفيذ عكس المصروف.');
        return;
      }
      setReversingExpense(null);
    } finally {
      setIsReversing(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="مصروفات الصندوق"
        description="توثيق ومراقبة جميع بنود الصرف وربطها المباشر بدفتر الحركات النقدية والرصيد الفعلي التراكمي للصندوق."
        action={
          <button
            type="button"
            onClick={openAddModal}
            className="w-full sm:w-auto min-h-[44px] inline-flex items-center justify-center gap-2 px-4 rounded-xl bg-[#2878C8] hover:bg-[#123B70] text-white text-sm font-semibold transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>تسجيل مصروف جديد</span>
          </button>
        }
      />

      {/* Top KPI Cards */}
      <div className="grid grid-cols-1 min-[420px]:grid-cols-2 xl:grid-cols-4 gap-3.5 sm:gap-4">
        <StatCard
          title="إجمالي المصروفات النشطة"
          value={formatCurrency(filteredExpensesTotal)}
          subtitle="وفق التصفية الحالية (بدون المعكوسة)"
          icon={Wallet}
          accent="red"
        />
        <StatCard
          title="مصروفات الشهر الحالي"
          value={formatCurrency(monthExpenses)}
          subtitle={currentMonthLabel}
          icon={Calendar}
          accent="amber"
        />
        <StatCard
          title="عدد سندات الصرف النشطة"
          value={`${activeFilteredExpenses.length} عمليات`}
          subtitle={
            filteredExpenses.length > activeFilteredExpenses.length
              ? `إجمالي السجلات شامل المعكوسة: ${filteredExpenses.length}`
              : 'سندات صرف معتمدة وموثقة'
          }
          icon={FileSpreadsheet}
          accent="royal"
        />
        <StatCard
          title="الرصيد الحالي للصندوق (تراكمي)"
          value={formatCurrency(currentFundBalance)}
          subtitle={
            marriageAidOutflowTotal > 0
              ? `التحصيل ${formatCurrency(totalRevenue)} · معونة الزواج ${formatCurrency(marriageAidOutflowTotal)}`
              : `إجمالي التحصيل ${formatCurrency(totalRevenue)}`
          }
          icon={Landmark}
          accent={currentFundBalance >= 0 ? 'green' : 'red'}
        />
      </div>

      {/* Filters Toolbar */}
      <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-[0_1px_3px_rgba(18,59,112,0.04)] space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
          <div className="relative sm:col-span-2 lg:col-span-2">
            <Search className="w-4 h-4 text-[#5A687A] absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="بحث برقم العملية أو عنوان المصروف أو السبب..."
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

          <select
            value={yearFilter}
            onChange={(e) => setYearFilter(e.target.value)}
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm font-medium focus:outline-none focus:border-[#2878C8]"
          >
            <option value="all">جميع السنوات</option>
            {yearConfigs.map((y) => (
              <option key={y.year} value={y.year}>
                سنة {y.year}
              </option>
            ))}
          </select>

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as 'all' | ExpenseCategory)}
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm font-medium focus:outline-none focus:border-[#2878C8]"
          >
            <option value="all">جميع التصنيفات</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | ExpenseStatus)}
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm font-medium focus:outline-none focus:border-[#2878C8]"
          >
            <option value="all">جميع الحالات</option>
            <option value="نشط">نشط (معتمد)</option>
            <option value="معكوس">معكوس / ملغى</option>
          </select>

          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as 'newest' | 'oldest' | 'highest')}
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm font-medium focus:outline-none focus:border-[#2878C8]"
          >
            <option value="newest">الأحدث أولاً</option>
            <option value="oldest">الأقدم أولاً</option>
            <option value="highest">الأعلى مبلغاً</option>
          </select>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-[11px] font-bold text-[#5A687A] mb-1">من تاريخ</label>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm tabular-nums focus:outline-none focus:border-[#2878C8]"
            />
          </div>
          <div>
            <label className="block text-[11px] font-bold text-[#5A687A] mb-1">إلى تاريخ</label>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-sm tabular-nums focus:outline-none focus:border-[#2878C8]"
            />
          </div>
          {(dateFrom || dateTo || statusFilter !== 'all' || yearFilter !== 'all' || categoryFilter !== 'all' || search) && (
            <div className="sm:col-span-2 flex items-end">
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setYearFilter('all');
                  setCategoryFilter('all');
                  setStatusFilter('all');
                  setDateFrom('');
                  setDateTo('');
                }}
                className="min-h-[44px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-[#172B45] cursor-pointer"
              >
                إعادة ضبط التصفية
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Category Chart + Expenses Table */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-1">
          <ExpenseCategoryChart items={categoryTotals} />
        </div>

        <div className="lg:col-span-2 bg-white rounded-2xl border border-slate-200/80 shadow-[0_1px_3px_rgba(18,59,112,0.04)] overflow-hidden">
          <div className="px-4 sm:px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-bold text-[#172B45]">
              سجل عمليات الصرف وأثرها على الرصيد
            </h3>
            <span className="text-xs font-semibold text-[#123B70] tabular-nums">
              الرصيد الحالي للصندوق: {formatCurrency(currentFundBalance)}
            </span>
          </div>

          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-right border-collapse">
              <thead>
                <tr className="bg-[#F8FAFC] border-b border-slate-200 text-xs font-bold text-[#5A687A]">
                  <th className="py-3 px-4">رقم العملية</th>
                  <th className="py-3 px-4">عنوان المصروف والسبب</th>
                  <th className="py-3 px-4">التصنيف والحالة</th>
                  <th className="py-3 px-4">المبلغ</th>
                  <th className="py-3 px-4">الرصيد قبل / بعد</th>
                  <th className="py-3 px-4">التاريخ والتسجيل</th>
                  <th className="py-3 px-4 text-center">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredExpenses.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="p-6">
                      <EmptyState
                        icon={FileSpreadsheet}
                        title="لا توجد مصروفات مطابقة"
                        description="جرّب تغيير معايير التصفية أو سجّل مصروفاً جديداً."
                      />
                    </td>
                  </tr>
                ) : (
                  filteredExpenses.map((exp) => {
                    const reversed = isExpenseReversed(exp);
                    const linkedCashTx = Boolean(exp.cashTransactionId || cashTxByExpenseId.has(exp.id));
                    return (
                      <tr
                        key={exp.id}
                        className={reversed ? 'bg-slate-50/70 opacity-80' : 'hover:bg-[#F8FAFC]'}
                      >
                        <td className="py-3.5 px-4 text-xs font-bold text-[#2878C8] tabular-nums whitespace-nowrap">
                          <div>{exp.operationNumber}</div>
                          <div className="text-[10px] font-medium text-[#5A687A] inline-flex items-center gap-1 mt-0.5">
                            <Link2 className="w-3 h-3" />
                            <span>{linkedCashTx ? 'مربوط بالنقدية' : 'بانتظار الترحيل'}</span>
                          </div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className={`font-bold ${reversed ? 'line-through text-[#5A687A]' : 'text-[#172B45]'}`}>
                            {exp.title}
                          </div>
                          <div className="text-xs text-[#5A687A]">
                            {reversed && exp.reversalReason
                              ? `سبب العكس: ${exp.reversalReason}`
                              : exp.reason}
                          </div>
                        </td>
                        <td className="py-3.5 px-4 text-xs text-[#172B45] whitespace-nowrap space-y-1">
                          <div>{exp.category}</div>
                          <StatusIndicator
                            label={reversed ? 'معكوس' : 'نشط'}
                            tone={reversed ? 'warning' : 'success'}
                          />
                        </td>
                        <td
                          className={`py-3.5 px-4 font-bold tabular-nums whitespace-nowrap ${
                            reversed ? 'line-through text-[#5A687A]' : 'text-[#B83838]'
                          }`}
                        >
                          -{formatCurrency(exp.amount)}
                        </td>
                        <td className="py-3.5 px-4 text-xs tabular-nums whitespace-nowrap">
                          {reversed ? (
                            <span className="text-[#5A687A]">أُعيد الأثر للرصيد</span>
                          ) : (
                            <div className="space-y-0.5">
                              <div className="text-[#5A687A]">قبل: {formatCurrency(exp.balanceBefore)}</div>
                              <div
                                className={`font-bold ${
                                  exp.balanceAfter < 0 ? 'text-[#B83838]' : 'text-[#123B70]'
                                }`}
                              >
                                بعد: {formatCurrency(exp.balanceAfter)}
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-xs text-[#5A687A] tabular-nums whitespace-nowrap">
                          <div className="font-semibold text-[#172B45]">{exp.date}</div>
                          {exp.createdAt && (
                            <div className="text-[10px] opacity-80">
                              أُدخل: {formatCashCreatedAtLabel(exp.createdAt)}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <div className="flex items-center justify-center gap-1">
                            <button
                              type="button"
                              onClick={() => setDetailExpense(exp)}
                              title="تفاصيل سند الصرف"
                              aria-label="تفاصيل سند الصرف"
                              className="w-9 h-9 rounded-lg inline-flex items-center justify-center text-[#2878C8] hover:bg-[#EAF3FC] transition-colors cursor-pointer"
                            >
                              <Eye className="w-4 h-4" />
                            </button>
                            {!reversed && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => openEditModal(exp)}
                                  title="تعديل المصروف"
                                  aria-label="تعديل المصروف"
                                  className="w-9 h-9 rounded-lg inline-flex items-center justify-center text-[#5A687A] hover:text-[#123B70] hover:bg-slate-100 transition-colors cursor-pointer"
                                >
                                  <Pencil className="w-4 h-4" />
                                </button>
                                {onReverseExpense && (
                                  <button
                                    type="button"
                                    onClick={() => openReverseModal(exp)}
                                    title="عكس / إلغاء المصروف"
                                    aria-label="عكس / إلغاء المصروف"
                                    className="w-9 h-9 rounded-lg inline-flex items-center justify-center text-[#B83838] hover:bg-[#DC5555]/10 transition-colors cursor-pointer"
                                  >
                                    <RotateCcw className="w-4 h-4" />
                                  </button>
                                )}
                              </>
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

          {/* Mobile Cards */}
          <div className="md:hidden divide-y divide-slate-100">
            {filteredExpenses.length === 0 ? (
              <div className="p-4">
                <EmptyState
                  icon={FileSpreadsheet}
                  title="لا توجد مصروفات مطابقة"
                  description="جرّب تغيير معايير التصفية أو سجّل مصروفاً جديداً."
                />
              </div>
            ) : (
              filteredExpenses.map((exp) => {
                const reversed = isExpenseReversed(exp);
                const linkedCashTx = Boolean(exp.cashTransactionId || cashTxByExpenseId.has(exp.id));
                return (
                  <div key={exp.id} className={`p-4 space-y-2.5 ${reversed ? 'bg-slate-50/70 opacity-85' : ''}`}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-[#2878C8] tabular-nums">
                          {exp.operationNumber}
                        </span>
                        <StatusIndicator
                          label={reversed ? 'معكوس' : 'نشط'}
                          tone={reversed ? 'warning' : 'success'}
                        />
                      </div>
                      <span
                        className={`text-sm font-bold tabular-nums ${
                          reversed ? 'line-through text-[#5A687A]' : 'text-[#B83838]'
                        }`}
                      >
                        -{formatCurrency(exp.amount)}
                      </span>
                    </div>
                    <div className={`text-sm font-bold ${reversed ? 'line-through text-[#5A687A]' : 'text-[#172B45]'}`}>
                      {exp.title}
                    </div>
                    <div className="text-xs text-[#5A687A]">
                      {reversed && exp.reversalReason ? `سبب العكس: ${exp.reversalReason}` : exp.reason}
                    </div>
                    {!reversed && (
                      <div className="grid grid-cols-1 min-[360px]:grid-cols-2 gap-2 p-2.5 rounded-xl bg-[#F8FAFC] text-xs tabular-nums">
                        <div className="text-[#5A687A]">قبل: <strong className="text-[#172B45]">{formatCurrency(exp.balanceBefore)}</strong></div>
                        <div
                          className={`font-bold ${
                            exp.balanceAfter < 0 ? 'text-[#B83838]' : 'text-[#123B70]'
                          }`}
                        >
                          بعد: {formatCurrency(exp.balanceAfter)}
                        </div>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#5A687A]">
                      <span>{exp.category} · {linkedCashTx ? 'مربوط بالنقدية' : 'بانتظار الترحيل'}</span>
                      <span className="tabular-nums">{exp.date}</span>
                    </div>
                    <div className="grid grid-cols-1 min-[340px]:grid-cols-3 gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setDetailExpense(exp)}
                        className="min-h-[44px] rounded-xl bg-[#EAF3FC] text-[#123B70] text-xs font-bold cursor-pointer inline-flex items-center justify-center gap-1.5 active:scale-[0.98]"
                      >
                        <Eye className="w-4 h-4" />
                        <span>التفاصيل</span>
                      </button>
                      {!reversed && (
                        <>
                          <button
                            type="button"
                            onClick={() => openEditModal(exp)}
                            className="min-h-[44px] rounded-xl bg-slate-100 text-[#172B45] text-xs font-bold cursor-pointer inline-flex items-center justify-center gap-1.5 active:scale-[0.98]"
                          >
                            <Pencil className="w-4 h-4" />
                            <span>تعديل</span>
                          </button>
                          {onReverseExpense && (
                            <button
                              type="button"
                              onClick={() => openReverseModal(exp)}
                              className="min-h-[44px] rounded-xl bg-[#DC5555]/10 text-[#B83838] text-xs font-bold cursor-pointer inline-flex items-center justify-center gap-1.5 active:scale-[0.98]"
                            >
                              <RotateCcw className="w-4 h-4" />
                              <span>عكس</span>
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Details Modal */}
      <Modal
        isOpen={Boolean(detailExpense)}
        onClose={() => setDetailExpense(null)}
        title="تفاصيل سند الصرف"
        subtitle={detailExpense?.operationNumber}
        size="sm"
      >
        {detailExpense && (
          <div className="space-y-4 text-xs">
            <div className="p-4 rounded-xl bg-[#F8FAFC] border border-slate-200 space-y-2.5">
              <div className="flex flex-wrap justify-between items-center gap-2">
                <span className="text-[#5A687A]">الحالة:</span>
                <StatusIndicator
                  label={isExpenseReversed(detailExpense) ? 'معكوس / ملغى' : 'نشط (معتمد)'}
                  tone={isExpenseReversed(detailExpense) ? 'warning' : 'success'}
                />
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">العنوان:</span>
                <strong className="text-[#172B45]">{detailExpense.title}</strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">التصنيف:</span>
                <strong>{detailExpense.category}</strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">السنة المالية:</span>
                <strong className="tabular-nums">{detailExpense.year}</strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">تاريخ الصرف الفعلي:</span>
                <strong className="tabular-nums">{detailExpense.date}</strong>
              </div>
              {detailExpense.createdAt && (
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-[#5A687A]">وقت التسجيل في النظام:</span>
                  <strong className="tabular-nums">{formatCashCreatedAtLabel(detailExpense.createdAt)}</strong>
                </div>
              )}
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">المبلغ المصروف:</span>
                <strong className="text-[#B83838] tabular-nums">
                  {formatCurrency(detailExpense.amount)}
                </strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">الرصيد قبل الصرف:</span>
                <strong className="tabular-nums">
                  {formatCurrency(detailExpense.balanceBefore)}
                </strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">الرصيد بعد الصرف:</span>
                <strong className="text-[#123B70] tabular-nums">
                  {formatCurrency(detailExpense.balanceAfter)}
                </strong>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-[#5A687A]">مسجل العملية:</span>
                <strong>{detailExpense.recordedBy}</strong>
              </div>
              {detailExpense.cashTransactionId && (
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-[#5A687A]">معرف الحركة النقدية:</span>
                  <strong className="font-mono text-[11px]">{detailExpense.cashTransactionId.slice(0, 18)}</strong>
                </div>
              )}
              {detailExpense.lastEditReason && (
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-[#5A687A]">آخر سبب تعديل:</span>
                  <strong>{detailExpense.lastEditReason}</strong>
                </div>
              )}
              {isExpenseReversed(detailExpense) && (
                <>
                  <div className="flex flex-wrap justify-between gap-2 text-[#8A530B]">
                    <span>سبب العكس:</span>
                    <strong>{detailExpense.reversalReason || '—'}</strong>
                  </div>
                  {detailExpense.reversedByName && (
                    <div className="flex flex-wrap justify-between gap-2 text-[#8A530B]">
                      <span>تم العكس بواسطة:</span>
                      <strong>{detailExpense.reversedByName}</strong>
                    </div>
                  )}
                </>
              )}
            </div>
            <div>
              <div className="font-bold text-[#172B45] mb-1">السبب والملاحظات:</div>
              <p className="p-3 rounded-xl border border-slate-200 text-[#5A687A] leading-relaxed">
                {detailExpense.reason}
                {detailExpense.notes ? ` — ${detailExpense.notes}` : ''}
              </p>
            </div>
            <div className="flex justify-end gap-2">
              {!isExpenseReversed(detailExpense) && onReverseExpense && (
                <button
                  type="button"
                  onClick={() => {
                    const target = detailExpense;
                    setDetailExpense(null);
                    openReverseModal(target);
                  }}
                  className="min-h-[44px] px-4 rounded-xl bg-[#DC5555]/10 hover:bg-[#DC5555]/20 text-[#B83838] font-bold cursor-pointer inline-flex items-center justify-center gap-1.5"
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>عكس / إلغاء المصروف</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setDetailExpense(null)}
                className="w-full sm:w-auto min-h-[44px] px-5 rounded-xl bg-[#2878C8] hover:bg-[#123B70] text-white font-bold cursor-pointer inline-flex items-center justify-center"
              >
                إغلاق
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Add / Edit Expense Modal with Live Balance Impact */}
      <Modal
        isOpen={modalOpen}
        onClose={() => !isSubmitting && setModalOpen(false)}
        title={editingExpense ? 'تعديل سند مصروف (مع قيد تسوية)' : 'تسجيل مصروف جديد'}
        subtitle={`المسؤول: ${currentUser.name} · معاينة الأثر الفوري على رصيد الصندوق`}
      >
        <form onSubmit={handleSave} className="space-y-4">
          {formError && (
            <div className="p-3 rounded-xl bg-[#DC5555]/10 border border-[#DC5555]/25 text-[#B83838] text-xs font-semibold">
              {formError}
            </div>
          )}
          <div>
            <label className="block text-xs font-bold text-[#172B45] mb-1.5">اسم المصروف</label>
            <input
              type="text"
              required
              disabled={isSubmitting}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setFormError('');
              }}
              placeholder="مثال: ضيافة الاجتماع السنوي"
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">المبلغ (ر.س)</label>
              <input
                type="number"
                required
                disabled={isSubmitting}
                step="0.01"
                min={0.01}
                value={amount}
                onChange={(e) => {
                  setAmount(Number(e.target.value) || 0);
                  setFormError('');
                }}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm font-bold tabular-nums focus:outline-none focus:border-[#2878C8]"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">السنة المالية</label>
              <select
                value={year}
                disabled={isSubmitting}
                onChange={(e) => setYear(Number(e.target.value))}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm font-semibold focus:outline-none focus:border-[#2878C8]"
              >
                {yearConfigs.map((y) => (
                  <option key={y.year} value={y.year}>
                    {y.year}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold text-[#172B45] mb-1.5">تاريخ الصرف</label>
              <input
                type="date"
                required
                disabled={isSubmitting}
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm tabular-nums focus:outline-none focus:border-[#2878C8]"
              />
            </div>
          </div>

          {/* Live Fund Balance Impact Box */}
          <div className="p-3 rounded-xl bg-[#EAF3FC] border border-[#4A90D9]/35 text-xs space-y-1.5 tabular-nums">
            <div className="flex justify-between text-[#123B70]">
              <span>رصيد الصندوق الحالي:</span>
              <strong>{formatCurrency(currentFundBalance)}</strong>
            </div>
            <div className="flex justify-between text-[#123B70]">
              <span>رصيد الصندوق بعد الحفظ:</span>
              <strong
                className={projectedBalanceAfter < 0 ? 'text-[#B83838]' : 'text-[#127C51]'}
              >
                {formatCurrency(projectedBalanceAfter)}
              </strong>
            </div>
          </div>

          {projectedBalanceAfter < 0 && (
            <div className="p-3 rounded-xl bg-[#E99A35]/15 border border-[#E99A35]/35 text-[#8A530B] text-xs font-semibold flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                تنبيه: قيمة المصروف تتجاوز رصيد الصندوق المتاح، وسيظهر الرصيد بالسالب لحين
                تحصيل إيرادات إضافية أو مراجعة قرار الصرف.
              </span>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-[#172B45] mb-1.5">تصنيف المصروف</label>
            <select
              value={category}
              disabled={isSubmitting}
              onChange={(e) => setCategory(e.target.value as ExpenseCategory)}
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
            >
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-bold text-[#172B45] mb-1.5">وصف أو سبب الصرف</label>
            <input
              type="text"
              required
              disabled={isSubmitting}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="سبب الصرف التفصيلي..."
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
            />
          </div>

          {editingExpense && (
            <div>
              <label className="block text-xs font-bold text-[#123B70] mb-1.5">
                سبب التعديل الموثق (إلزامي)
              </label>
              <input
                type="text"
                required
                disabled={isSubmitting}
                value={editReason}
                onChange={(e) => {
                  setEditReason(e.target.value);
                  setFormError('');
                }}
                placeholder="مثال: تصحيح قيمة الفاتورة أو تعديل التصنيف..."
                className="w-full h-11 px-3.5 rounded-xl border border-[#2878C8]/45 bg-[#F8FAFC] text-sm focus:bg-white focus:outline-none focus:border-[#2878C8]"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-[#172B45] mb-1.5">ملاحظات</label>
            <textarea
              rows={2}
              disabled={isSubmitting}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="رقم الفاتورة أو أي ملاحظات إضافية..."
              className="w-full p-3 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
            />
          </div>

          <div className="pt-2 flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => setModalOpen(false)}
              className="w-full sm:w-auto min-h-[44px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-[#172B45] cursor-pointer inline-flex items-center justify-center disabled:opacity-50"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full sm:w-auto min-h-[44px] px-5 rounded-xl bg-[#2878C8] hover:bg-[#123B70] text-sm font-semibold text-white cursor-pointer inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>{editingExpense ? 'حفظ التعديل والتسوية' : 'حفظ وترحيل المصروف'}</span>
            </button>
          </div>
        </form>
      </Modal>

      {/* Immutable Reversal Modal */}
      <Modal
        isOpen={Boolean(reversingExpense)}
        onClose={() => !isReversing && setReversingExpense(null)}
        title="عكس وإلغاء مصروف معتمد"
        subtitle={reversingExpense ? `${reversingExpense.operationNumber} · ${reversingExpense.title}` : ''}
        size="sm"
      >
        {reversingExpense && (
          <form onSubmit={handleConfirmReverse} className="space-y-4 text-xs">
            <div className="p-3.5 rounded-xl bg-[#FFFBEB] border border-[#E99A35]/40 text-[#8A530B] leading-relaxed">
              لا يتم حذف السجلات المالية التاريخية. سيتم تعليم المصروف كـ <strong>«معكوس»</strong> مع إضافة قيد عكس مقابل في دفتر الحركات النقدية وتوثيق العملية في سجل التدقيق.
            </div>
            <div className="p-3.5 rounded-xl bg-[#F8FAFC] border border-slate-200 space-y-1.5 tabular-nums">
              <div className="flex justify-between">
                <span className="text-[#5A687A]">المبلغ المعكوس:</span>
                <strong className="text-[#127C51]">+{formatCurrency(reversingExpense.amount)}</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-[#5A687A]">الرصيد الحالي:</span>
                <strong>{formatCurrency(currentFundBalance)}</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-[#5A687A]">الرصيد بعد العكس:</span>
                <strong className="text-[#123B70]">
                  {formatCurrency(addCurrency(currentFundBalance, reversingExpense.amount))}
                </strong>
              </div>
            </div>
            {reversalError && (
              <div className="p-3 rounded-xl bg-[#DC5555]/10 border border-[#DC5555]/25 text-[#B83838] font-semibold">
                {reversalError}
              </div>
            )}
            <div>
              <label className="block font-bold text-[#172B45] mb-1.5">
                سبب عكس / إلغاء المصروف (إلزامي)
              </label>
              <textarea
                rows={3}
                required
                disabled={isReversing}
                value={reversalReason}
                onChange={(e) => {
                  setReversalReason(e.target.value);
                  setReversalError('');
                }}
                placeholder="مثال: إلغاء الفاتورة واسترجاع المبلغ من المورد..."
                className="w-full p-3 rounded-xl border border-slate-200 text-sm focus:outline-none focus:border-[#2878C8]"
              />
            </div>
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5 pt-1">
              <button
                type="button"
                disabled={isReversing}
                onClick={() => setReversingExpense(null)}
                className="w-full sm:w-auto min-h-[44px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-sm font-semibold text-[#172B45] cursor-pointer disabled:opacity-50"
              >
                تراجع
              </button>
              <button
                type="submit"
                disabled={isReversing}
                className="w-full sm:w-auto min-h-[44px] px-5 rounded-xl bg-[#B83838] hover:bg-[#992B2B] text-sm font-semibold text-white cursor-pointer inline-flex items-center justify-center gap-2 disabled:opacity-60"
              >
                {isReversing && <Loader2 className="w-4 h-4 animate-spin" />}
                <span>تأكيد عكس المصروف</span>
              </button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
