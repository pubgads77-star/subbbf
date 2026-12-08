import {
  AuditLog,
  CashTransaction,
  CashTransactionCategory,
  CashTransactionDirection,
  Due,
  DueType,
  Expense,
  ExpenseCategory,
  FundSettings,
  Group,
  MarriageAid,
  MarriageAidDisbursement,
  Member,
  MemberYearSubscription,
  PaymentRecord,
  Qitta,
  QittaPayment,
  ReportType,
  SystemUser,
  YearConfig,
} from '../types';
import {
  ARABIC_MONTHS,
  addCurrency,
  computeMemberYearTotals,
  fromHalalas,
  getTodayArabicDate,
  getTodayIsoDate,
  isEffectivePayment,
  isEligibleForFund,
  isFutureScheduledYear,
  isSubscriptionRowOverdue,
  subtractCurrency,
  sumEffectivePayments,
  toHalalas,
} from './formatters';
import { computeMemberYearDuesSummary } from './financialYears';
import {
  annotateCashTransactionsRunningBalance,
  computeUnifiedFundBalance,
  isActiveExpense,
  isExpenseReversed,
} from './fundBalance';
import {
  computeQittaFinancialSummary,
  computeQittaParticipantStatus,
  normalizeQittaStatus,
} from './qittat';
import {
  computeMarriageAidAmounts,
  resolveAidMemberDetails,
} from './marriageAid';
import {
  ExcelColumnType,
  ExcelSummaryRow,
  ReportExcelSheet,
} from './exportReports';
import { isActiveAccount } from '../services/rbac';

export const REPORT_OPTIONS: { id: ReportType; label: string }[] = [
  { id: 'comprehensive', label: 'التقرير المالي الشامل للصندوق' },
  { id: 'members', label: 'تقرير الأعضاء' },
  { id: 'member-statement', label: 'كشف حساب عضو محدد' },
  { id: 'groups', label: 'تقرير المجموعات' },
  { id: 'annual-subs', label: 'تقرير الاشتراكات السنوية' },
  { id: 'monthly-subs', label: 'تقرير الاشتراكات الشهرية' },
  { id: 'payments', label: 'تقرير المدفوعات' },
  { id: 'overdue', label: 'تقرير المتأخرات' },
  { id: 'expenses', label: 'تقرير المصروفات' },
  { id: 'qittat', label: 'تقرير القطات' },
  { id: 'marriage-aid', label: 'تقرير معونة الزواج' },
  { id: 'cash-transactions', label: 'تقرير دفتر الحركات النقدية' },
];

export const GROUP_LEADER_REPORT_IDS: ReportType[] = [
  'comprehensive',
  'members',
  'member-statement',
  'groups',
  'annual-subs',
  'monthly-subs',
  'payments',
  'overdue',
];

export function getAllowedReportTypes(user: SystemUser | null | undefined): { id: ReportType; label: string }[] {
  if (!isActiveAccount(user)) return [];
  const actor = user!;
  if (actor.role === 'مدير الصندوق') return REPORT_OPTIONS;
  if (actor.role === 'رئيس المجموعة') {
    return REPORT_OPTIONS.filter((r) => GROUP_LEADER_REPORT_IDS.includes(r.id));
  }
  // مسؤول القطات is strictly blocked from ReportsPage general fund reports
  return [];
}

export function getQittaScopedReportOptions(): { id: ReportType; label: string }[] {
  return [{ id: 'qittat', label: 'التقرير المالي المستقل للقطات' }];
}

export function assertReportAccess(
  user: SystemUser | null | undefined,
  reportType: ReportType,
  requestedGroupId?: string,
  options?: { sourceModule?: 'reports' | 'qittat-module' }
): { ok: true; effectiveGroupId: string } | { ok: false; error: string } {
  if (!isActiveAccount(user)) {
    return { ok: false, error: 'الحساب غير نشط أو انتهت الجلسة.' };
  }
  const actor = user!;

  if (actor.role === 'مسؤول القطات') {
    if (options?.sourceModule === 'qittat-module' && reportType === 'qittat') {
      return { ok: true, effectiveGroupId: 'all' };
    }
    return {
      ok: false,
      error: 'غير مصرح لمسؤول القطات بالوصول إلى تقارير الصندوق العام أو تصديرها.',
    };
  }

  if (actor.role === 'رئيس المجموعة') {
    if (!GROUP_LEADER_REPORT_IDS.includes(reportType)) {
      return {
        ok: false,
        error: 'غير مصرح لرئيس المجموعة بالوصول إلى تقارير المصروفات أو القطات أو معونة الزواج أو دفتر النقدية.',
      };
    }
    if (!actor.groupId) {
      return { ok: false, error: 'لم يتم ربط حساب رئيس المجموعة بمجموعة محددة.' };
    }
    if (
      requestedGroupId &&
      requestedGroupId !== 'all' &&
      requestedGroupId !== actor.groupId
    ) {
      return {
        ok: false,
        error: 'غير مصرح لرئيس المجموعة باستعراض أو تصدير بيانات مجموعة أخرى.',
      };
    }
    return { ok: true, effectiveGroupId: actor.groupId };
  }

  return { ok: true, effectiveGroupId: requestedGroupId || 'all' };
}

// ==================== CONTEXTUAL FILTER VISIBILITY ====================

export interface ReportFilterVisibility {
  showYear: boolean;
  allowAllYears: boolean;
  showGroup: boolean;
  showMember: boolean;
  showStatus: boolean;
  showDateRange: boolean;
  showOperationType: boolean;
  showExpenseCategory: boolean;
  showQittaPicker: boolean;
  showDueType: boolean;
  showCashDirection: boolean;
  showCashCategory: boolean;
}

export function getAvailableFiltersForReport(
  reportType: ReportType,
  isGroupLeader: boolean,
  isQittaModuleMode = false
): ReportFilterVisibility {
  if (isQittaModuleMode || reportType === 'qittat') {
    return {
      showYear: false,
      allowAllYears: false,
      showGroup: false,
      showMember: true,
      showStatus: true,
      showDateRange: true,
      showOperationType: false,
      showExpenseCategory: false,
      showQittaPicker: true,
      showDueType: false,
      showCashDirection: false,
      showCashCategory: false,
    };
  }

  switch (reportType) {
    case 'comprehensive':
      return {
        showYear: true,
        allowAllYears: true,
        showGroup: !isGroupLeader,
        showMember: false,
        showStatus: false,
        showDateRange: true,
        showOperationType: !isGroupLeader,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'members':
      return {
        showYear: false,
        allowAllYears: false,
        showGroup: !isGroupLeader,
        showMember: true,
        showStatus: true,
        showDateRange: false,
        showOperationType: false,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'member-statement':
      return {
        showYear: true,
        allowAllYears: true,
        showGroup: !isGroupLeader,
        showMember: true,
        showStatus: false,
        showDateRange: true,
        showOperationType: false,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'groups':
      return {
        showYear: true,
        allowAllYears: true,
        showGroup: !isGroupLeader,
        showMember: false,
        showStatus: false,
        showDateRange: false,
        showOperationType: false,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'annual-subs':
      return {
        showYear: true,
        allowAllYears: true,
        showGroup: !isGroupLeader,
        showMember: true,
        showStatus: true,
        showDateRange: false,
        showOperationType: false,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'monthly-subs':
      return {
        showYear: true,
        allowAllYears: false,
        showGroup: !isGroupLeader,
        showMember: true,
        showStatus: false,
        showDateRange: false,
        showOperationType: false,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'payments':
      return {
        showYear: true,
        allowAllYears: true,
        showGroup: !isGroupLeader,
        showMember: true,
        showStatus: true,
        showDateRange: true,
        showOperationType: false,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'overdue':
      return {
        showYear: true,
        allowAllYears: true,
        showGroup: !isGroupLeader,
        showMember: true,
        showStatus: false,
        showDateRange: false,
        showOperationType: false,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: true,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'expenses':
      return {
        showYear: true,
        allowAllYears: true,
        showGroup: false,
        showMember: false,
        showStatus: true,
        showDateRange: true,
        showOperationType: false,
        showExpenseCategory: true,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'marriage-aid':
      return {
        showYear: true,
        allowAllYears: true,
        showGroup: !isGroupLeader,
        showMember: true,
        showStatus: true,
        showDateRange: true,
        showOperationType: false,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: false,
        showCashCategory: false,
      };
    case 'cash-transactions':
      return {
        showYear: true,
        allowAllYears: true,
        showGroup: false,
        showMember: true,
        showStatus: false,
        showDateRange: true,
        showOperationType: false,
        showExpenseCategory: false,
        showQittaPicker: false,
        showDueType: false,
        showCashDirection: true,
        showCashCategory: true,
      };
  }
}

export function getStatusOptionsForReport(
  reportType: ReportType,
  isGroupLeader: boolean
): { value: string; label: string }[] {
  switch (reportType) {
    case 'members':
      return [
        { value: 'all', label: 'جميع حالات الاشتراك' },
        { value: 'مسدد', label: 'مسدد' },
        { value: 'مسدد جزئياً', label: 'مسدد جزئياً' },
        { value: 'متأخر', label: 'متأخر' },
        { value: 'نشط', label: 'حالة العضوية: نشط' },
        { value: 'موقوف', label: 'حالة العضوية: موقوف' },
      ];
    case 'annual-subs':
      return [
        { value: 'all', label: 'جميع الحالات' },
        { value: 'مسدد', label: 'مسدد بالكامل' },
        { value: 'مسدد جزئياً', label: 'مسدد جزئياً' },
        { value: 'متأخر', label: 'متأخر' },
      ];
    case 'payments':
      return [
        { value: 'all', label: 'جميع الدفعات الفعالة' },
        { value: 'مكتمل', label: 'مكتمل' },
        { value: 'مدفوع جزئياً', label: 'مدفوع جزئياً' },
        { value: 'معكوس', label: 'معكوس' },
      ];
    case 'expenses':
      return [
        { value: 'all', label: 'جميع المصروفات النشطة' },
        { value: 'معكوس', label: 'المصروفات المعكوسة' },
      ];
    case 'qittat':
      return [
        { value: 'all', label: 'جميع الحالات' },
        { value: 'قيد التحصيل', label: 'قيد التحصيل' },
        { value: 'مكتملة السداد', label: 'مكتملة السداد' },
        { value: 'ملغاة', label: 'ملغاة' },
      ];
    case 'marriage-aid':
      if (isGroupLeader) return [{ value: 'all', label: 'الكل' }];
      return [
        { value: 'all', label: 'جميع الحالات' },
        { value: 'قيد المراجعة', label: 'قيد المراجعة' },
        { value: 'معتمدة ولم تصرف', label: 'معتمدة ولم تصرف' },
        { value: 'صُرفت جزئياً', label: 'صُرفت جزئياً' },
        { value: 'صُرفت بالكامل', label: 'صُرفت بالكامل' },
        { value: 'مرفوضة', label: 'مرفوضة' },
        { value: 'ملغاة', label: 'ملغاة' },
      ];
    default:
      return [{ value: 'all', label: 'جميع الحالات' }];
  }
}

// ==================== EXPORT FIELD REGISTRY (PII SAFE) ====================

export interface ExportFieldOption {
  id: string;
  label: string;
  category:
    | 'بيانات الأعضاء'
    | 'الاشتراكات والسداد'
    | 'البيانات المالية'
    | 'المجموعات'
    | 'القطات'
    | 'معونة الزواج'
    | 'دفتر النقدية';
  defaultSelected?: boolean;
  isPii?: boolean;
}

export const PII_FIELD_IDS = new Set([
  'mem_national_id',
  'pay_national_id',
  'ma_national_id',
  'stmt_national_id',
  'mem_roster_national_id',
]);

export function getExportFieldsForReport(
  reportType: ReportType,
  isGroupLeader: boolean,
  options?: { isQittaManager?: boolean }
): ExportFieldOption[] {
  const isQittaMgr = Boolean(options?.isQittaManager);

  if (reportType === 'comprehensive') {
    const list: ExportFieldOption[] = [
      { id: 'fin_kpis', label: 'الملخص الإحصائي العام', category: 'البيانات المالية', defaultSelected: true },
      { id: 'fin_revenue', label: 'إجمالي الإيرادات والاشتراكات', category: 'البيانات المالية', defaultSelected: true },
      { id: 'fin_overdue', label: 'المتأخرات والمستحقات المتبقية', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'subs_monthly_overview', label: 'ملخص الالتزام بالأشهر الاثني عشر', category: 'الاشتراكات والسداد', defaultSelected: false },
      { id: 'members_roster', label: 'كشف بيانات الأعضاء المشمولين', category: 'بيانات الأعضاء', defaultSelected: false },
      { id: 'groups_summary', label: 'ملخص المجموعات ورؤسائها', category: 'المجموعات', defaultSelected: false },
    ];
    if (!isGroupLeader) {
      list.splice(
        3,
        0,
        { id: 'fin_expenses', label: 'إجمالي المصروفات وصافي الرصيد', category: 'البيانات المالية', defaultSelected: true },
        { id: 'fin_expense_details', label: 'تفاصيل عمليات الصرف المسجلة', category: 'البيانات المالية', defaultSelected: true },
        { id: 'fin_cash_summary', label: 'الرصيد النقدي التراكمي وحركة الصندوق', category: 'البيانات المالية', defaultSelected: true },
        { id: 'qittat_summary', label: 'ملخص متحصلات القطات (معزولة)', category: 'القطات', defaultSelected: true },
        { id: 'marriage_summary', label: 'ملخص معونة الزواج المصروفة', category: 'معونة الزواج', defaultSelected: true }
      );
    }
    return list;
  }

  if (reportType === 'members') {
    return [
      { id: 'mem_serial', label: 'الرقم التسلسلي', category: 'بيانات الأعضاء', defaultSelected: true },
      { id: 'mem_name', label: 'أسماء الأعضاء', category: 'بيانات الأعضاء', defaultSelected: true },
      { id: 'mem_national_id', label: 'رقم الهوية (اختياري - حساس)', category: 'بيانات الأعضاء', defaultSelected: false, isPii: true },
      { id: 'mem_birth_date', label: 'تاريخ الميلاد', category: 'بيانات الأعضاء', defaultSelected: false },
      { id: 'mem_group', label: 'المجموعة ورئيسها', category: 'المجموعات', defaultSelected: true },
      { id: 'mem_join_date', label: 'تاريخ الانضمام', category: 'بيانات الأعضاء', defaultSelected: true },
      { id: 'mem_status', label: 'حالة العضوية والاشتراك', category: 'بيانات الأعضاء', defaultSelected: true },
      { id: 'mem_financials', label: 'ملخص مستحقات العضو ومدفوعاته', category: 'الاشتراكات والسداد', defaultSelected: true },
    ];
  }

  if (reportType === 'annual-subs') {
    return [
      { id: 'mem_name', label: 'أسماء الأعضاء', category: 'بيانات الأعضاء', defaultSelected: true },
      { id: 'mem_national_id', label: 'رقم الهوية (اختياري - حساس)', category: 'بيانات الأعضاء', defaultSelected: false, isPii: true },
      { id: 'mem_group', label: 'المجموعات', category: 'المجموعات', defaultSelected: true },
      { id: 'sub_year', label: 'السنة المالية', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_founding', label: 'رسوم التأسيس', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_monthly', label: 'الاشتراكات الشهرية (المحصل)', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_months_12', label: 'تفصيل الأشهر الاثني عشر', category: 'الاشتراكات والسداد', defaultSelected: false },
      { id: 'sub_due', label: 'المبالغ المطلوبة', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_paid', label: 'المبالغ المدفوعة', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_remaining', label: 'المبالغ المتبقية', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_status', label: 'حالة السداد', category: 'الاشتراكات والسداد', defaultSelected: true },
    ];
  }

  if (reportType === 'overdue') {
    return [
      { id: 'mem_name', label: 'أسماء الأعضاء', category: 'بيانات الأعضاء', defaultSelected: true },
      { id: 'mem_national_id', label: 'رقم الهوية (اختياري - حساس)', category: 'بيانات الأعضاء', defaultSelected: false, isPii: true },
      { id: 'mem_group', label: 'المجموعات', category: 'المجموعات', defaultSelected: true },
      { id: 'sub_year', label: 'السنة الأصلية للمتأخر', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'due_item_label', label: 'البند المتأخر (تأسيس / شهر)', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_due', label: 'المبلغ الأصلي المستحق', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_paid', label: 'المدفوع', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_remaining', label: 'المتبقي الفعلي', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'sub_status', label: 'حالة التأخر', category: 'الاشتراكات والسداد', defaultSelected: true },
    ];
  }

  if (reportType === 'member-statement') {
    const list: ExportFieldOption[] = [
      { id: 'stmt_member_info', label: 'بيانات العضو (الاسم، الميلاد، الانضمام)', category: 'بيانات الأعضاء', defaultSelected: true },
      { id: 'stmt_national_id', label: 'رقم الهوية في الترويسة (اختياري - حساس)', category: 'بيانات الأعضاء', defaultSelected: false, isPii: true },
      { id: 'stmt_group', label: 'المجموعة التابع لها', category: 'المجموعات', defaultSelected: true },
      { id: 'stmt_subs_annual', label: 'الاشتراكات السنوية ورسوم التأسيس', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'stmt_months_12', label: 'تفصيل الأشهر الاثني عشر', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'stmt_payments', label: 'تفاصيل الدفعات وسندات السداد', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'stmt_previous_years', label: 'السنوات السابقة والرصيد التراكمي', category: 'الاشتراكات والسداد', defaultSelected: true },
    ];
    if (!isGroupLeader) {
      list.push(
        { id: 'stmt_qittat', label: 'مشاركات القطات ونصيب العضو', category: 'القطات', defaultSelected: true },
        { id: 'stmt_marriage', label: 'سجلات معونة الزواج وحالات الصرف', category: 'معونة الزواج', defaultSelected: true }
      );
    }
    return list;
  }

  if (reportType === 'groups') {
    return [
      { id: 'grp_name', label: 'أسماء المجموعات', category: 'المجموعات', defaultSelected: true },
      { id: 'grp_leader', label: 'رؤساء المجموعات', category: 'المجموعات', defaultSelected: true },
      { id: 'grp_members_count', label: 'عدد الأعضاء في كل مجموعة', category: 'المجموعات', defaultSelected: true },
      { id: 'grp_members_list', label: 'قائمة الأعضاء التابعين لكل مجموعة', category: 'المجموعات', defaultSelected: false },
      { id: 'grp_due', label: 'المبالغ المطلوبة', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'grp_paid', label: 'المبالغ المدفوعة', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'grp_remaining', label: 'المبالغ المتبقية', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'grp_overdue_count', label: 'عدد المتأخرين', category: 'الاشتراكات والسداد', defaultSelected: true },
    ];
  }

  if (reportType === 'monthly-subs') {
    return [
      { id: 'mon_name', label: 'الأشهر الاثنا عشر', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'mon_fee', label: 'قيمة الاشتراك الشهري', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'mon_paid_cnt', label: 'عدد المسددين', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'mon_unpaid_cnt', label: 'المتأخرون والسداد الجزئي', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'mon_rate', label: 'نسبة الالتزام الشهرية', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'mon_members_breakdown', label: 'كشف تفصيل الأشهر الاثني عشر للأعضاء', category: 'بيانات الأعضاء', defaultSelected: false },
    ];
  }

  if (reportType === 'payments') {
    return [
      { id: 'pay_receipt', label: 'رقم السند / الإيصال', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'pay_member', label: 'أسماء الأعضاء', category: 'بيانات الأعضاء', defaultSelected: true },
      { id: 'pay_national_id', label: 'رقم الهوية (اختياري - حساس)', category: 'بيانات الأعضاء', defaultSelected: false, isPii: true },
      { id: 'pay_group', label: 'المجموعات', category: 'المجموعات', defaultSelected: true },
      { id: 'pay_year', label: 'السنة المالية', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'pay_allocations', label: 'تفصيل البنود المسددة (تأسيس / أشهر)', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'pay_due', label: 'المبالغ المطلوبة', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'pay_amount', label: 'المبالغ المدفوعة', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'pay_remaining', label: 'المبالغ المتبقية', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'pay_details', label: 'طريقة الدفع والتاريخ والحالة والملاحظات', category: 'الاشتراكات والسداد', defaultSelected: true },
      { id: 'pay_recorded_by', label: 'مسجل بواسطة', category: 'الاشتراكات والسداد', defaultSelected: false },
    ];
  }

  if (reportType === 'expenses') {
    return [
      { id: 'exp_op', label: 'رقم العملية', category: 'البيانات المالية', defaultSelected: true },
      { id: 'exp_title_cat', label: 'عنوان المصروف والسبب والتصنيف', category: 'البيانات المالية', defaultSelected: true },
      { id: 'exp_year', label: 'السنة المالية', category: 'البيانات المالية', defaultSelected: true },
      { id: 'exp_amount', label: 'المبلغ المصروف', category: 'البيانات المالية', defaultSelected: true },
      { id: 'exp_status', label: 'حالة السند ومسجل بواسطة', category: 'البيانات المالية', defaultSelected: true },
      { id: 'exp_cash_ref', label: 'مرجع دفتر النقدية', category: 'البيانات المالية', defaultSelected: false },
      { id: 'exp_date_notes', label: 'تاريخ الصرف والملاحظات', category: 'البيانات المالية', defaultSelected: true },
    ];
  }

  if (reportType === 'qittat') {
    // Qitta manager never gets nationalId fields even if asked
    const base: ExportFieldOption[] = [
      { id: 'qit_name', label: 'اسم القطة والسبب', category: 'القطات', defaultSelected: true },
      { id: 'qit_date', label: 'تاريخ الإنشاء / الفاتورة', category: 'القطات', defaultSelected: true },
      { id: 'qit_total', label: 'المبلغ الإجمالي', category: 'القطات', defaultSelected: true },
      { id: 'qit_paid_rem', label: 'المحصل والمتبقي والحالة', category: 'القطات', defaultSelected: true },
      { id: 'qit_participants', label: 'تفاصيل المشاركين والأنصبة وتواريخ السداد', category: 'القطات', defaultSelected: true },
      { id: 'qit_payments_log', label: 'سجل سندات دفعات القطات', category: 'القطات', defaultSelected: true },
    ];
    return isQittaMgr ? base : base;
  }

  if (reportType === 'cash-transactions') {
    return [
      { id: 'cash_date', label: 'التاريخ الفعلي', category: 'دفتر النقدية', defaultSelected: true },
      { id: 'cash_direction', label: 'نوع الحركة (داخل / خارج)', category: 'دفتر النقدية', defaultSelected: true },
      { id: 'cash_category', label: 'التصنيف ومصدر القيد', category: 'دفتر النقدية', defaultSelected: true },
      { id: 'cash_desc', label: 'البيان / الوصف والمرجع', category: 'دفتر النقدية', defaultSelected: true },
      { id: 'cash_member', label: 'العضو والمجموعة', category: 'بيانات الأعضاء', defaultSelected: true },
      { id: 'cash_amount', label: 'قيمة الحركة', category: 'دفتر النقدية', defaultSelected: true },
      { id: 'cash_running', label: 'الرصيد الجاري', category: 'دفتر النقدية', defaultSelected: true },
      { id: 'cash_recorded_by', label: 'مسجل بواسطة والملاحظات', category: 'دفتر النقدية', defaultSelected: false },
    ];
  }

  // marriage-aid
  return [
    { id: 'ma_beneficiary', label: 'رقم الطلب وأسماء المستفيدين', category: 'معونة الزواج', defaultSelected: true },
    { id: 'ma_national_id', label: 'رقم الهوية (اختياري - حساس)', category: 'بيانات الأعضاء', defaultSelected: false, isPii: true },
    { id: 'ma_amount', label: 'المعتمد والمصروف فعلياً والمتبقي', category: 'معونة الزواج', defaultSelected: true },
    { id: 'ma_dates', label: 'تواريخ التسجيل والاعتماد والصرف', category: 'معونة الزواج', defaultSelected: true },
    { id: 'ma_status', label: 'الأهلية وحالة الصرف والملاحظات', category: 'معونة الزواج', defaultSelected: true },
    { id: 'ma_disbursements_log', label: 'سجل سندات الصرف التفصيلي', category: 'معونة الزواج', defaultSelected: true },
  ];
}

export function getDefaultFieldIds(
  reportType: ReportType,
  isGroupLeader: boolean,
  options?: { isQittaManager?: boolean }
): string[] {
  return getExportFieldsForReport(reportType, isGroupLeader, options)
    .filter((f) => f.defaultSelected !== false)
    .map((f) => f.id);
}

export function filterAuthorizedFieldIds(
  user: SystemUser | null | undefined,
  reportType: ReportType,
  requestedFieldIds: string[]
): string[] {
  const isQittaMgr = user?.role === 'مسؤول القطات';
  const isGroupLeader = user?.role === 'رئيس المجموعة';
  const allowed = new Set(
    getExportFieldsForReport(reportType, isGroupLeader, { isQittaManager: isQittaMgr }).map(
      (f) => f.id
    )
  );
  return requestedFieldIds.filter((id) => {
    if (!allowed.has(id)) return false;
    if (isQittaMgr && PII_FIELD_IDS.has(id)) return false;
    return true;
  });
}

// ==================== AUTHORITATIVE DATA BUILDERS ====================

export interface MemberSubReportRow {
  member: Member;
  year: number;
  config: YearConfig;
  sub: MemberYearSubscription | undefined;
  totals: ReturnType<typeof computeMemberYearTotals>;
}

export interface OverdueDueReportItem {
  id: string;
  memberId: string;
  memberName: string;
  nationalId: string;
  groupId: string;
  groupName: string;
  year: number;
  dueType: DueType;
  itemLabel: string;
  amountDue: number;
  amountPaid: number;
  amountRemaining: number;
  statusLabel: 'متأخر' | 'مدفوع جزئياً';
}

export function buildOverdueDueItems(params: {
  dues: Due[];
  scopedMembers: Member[];
  yearConfigs: YearConfig[];
  selectedYear: number | 'all';
  dueTypeFilter?: 'all' | DueType;
  fallbackMemberSubRows?: MemberSubReportRow[];
}): OverdueDueReportItem[] {
  const {
    dues,
    scopedMembers,
    yearConfigs,
    selectedYear,
    dueTypeFilter = 'all',
    fallbackMemberSubRows = [],
  } = params;

  const memberMap = new Map(scopedMembers.map((m) => [m.id, m]));
  const items: OverdueDueReportItem[] = [];
  const seenDueIds = new Set<string>();

  if (dues.length > 0) {
    for (const due of dues) {
      if (seenDueIds.has(due.id)) continue;
      seenDueIds.add(due.id);

      const member = memberMap.get(due.memberId);
      if (!member) continue;
      if (selectedYear !== 'all' && due.year !== selectedYear) continue;
      if (dueTypeFilter !== 'all' && due.type !== dueTypeFilter) continue;

      const remH = due.amountRemainingHalalas ?? toHalalas(due.amountRemaining);
      const paidH = due.amountPaidHalalas ?? toHalalas(due.amountPaid);
      const dueH = due.amountDueHalalas ?? toHalalas(due.amountDue);

      if (remH <= 0 || due.status === 'paid' || due.status === 'upcoming') continue;
      if (isFutureScheduledYear(due.year, yearConfigs) && paidH === 0) continue;

      const itemLabel =
        due.type === 'founding'
          ? 'رسوم التأسيس'
          : due.monthKey !== undefined
            ? ARABIC_MONTHS[due.monthKey] ?? `شهر ${due.monthKey + 1}`
            : 'اشتراك شهري';

      items.push({
        id: due.id,
        memberId: member.id,
        memberName: member.name,
        nationalId: member.nationalId,
        groupId: member.groupId,
        groupName: member.groupName,
        year: due.year,
        dueType: due.type,
        itemLabel,
        amountDue: fromHalalas(dueH),
        amountPaid: fromHalalas(paidH),
        amountRemaining: fromHalalas(remH),
        statusLabel: paidH > 0 || due.status === 'partial' ? 'مدفوع جزئياً' : 'متأخر',
      });
    }

    return items.sort((a, b) => {
      if (a.year !== b.year) return a.year - b.year;
      if (a.memberName !== b.memberName) return a.memberName.localeCompare(b.memberName, 'ar');
      return a.dueType === 'founding' ? -1 : 1;
    });
  }

  // Fallback for legacy datasets where `dues` array wasn't generated yet
  for (const row of fallbackMemberSubRows) {
    if (!isSubscriptionRowOverdue(row.sub, row.totals, row.year, yearConfigs)) continue;
    if (dueTypeFilter === 'all' || dueTypeFilter === 'founding') {
      const fRemH = toHalalas(row.totals.foundingRemaining);
      if (fRemH > 0) {
        items.push({
          id: `fallback-${row.member.id}-${row.year}-founding`,
          memberId: row.member.id,
          memberName: row.member.name,
          nationalId: row.member.nationalId,
          groupId: row.member.groupId,
          groupName: row.member.groupName,
          year: row.year,
          dueType: 'founding',
          itemLabel: 'رسوم التأسيس',
          amountDue: row.totals.foundingDue,
          amountPaid: row.totals.foundingPaid,
          amountRemaining: row.totals.foundingRemaining,
          statusLabel: toHalalas(row.totals.foundingPaid) > 0 ? 'مدفوع جزئياً' : 'متأخر',
        });
      }
    }
    if (dueTypeFilter === 'all' || dueTypeFilter === 'monthly') {
      row.totals.unpaidMonthIndices.forEach((mIdx) => {
        const mPaid = row.totals.monthPaidAmounts[mIdx] ?? 0;
        const mRem = subtractCurrency(row.config.monthlyFee, mPaid);
        if (toHalalas(mRem) <= 0) return;
        items.push({
          id: `fallback-${row.member.id}-${row.year}-m${mIdx}`,
          memberId: row.member.id,
          memberName: row.member.name,
          nationalId: row.member.nationalId,
          groupId: row.member.groupId,
          groupName: row.member.groupName,
          year: row.year,
          dueType: 'monthly',
          itemLabel: ARABIC_MONTHS[mIdx] ?? `شهر ${mIdx + 1}`,
          amountDue: row.config.monthlyFee,
          amountPaid: mPaid,
          amountRemaining: mRem,
          statusLabel: toHalalas(mPaid) > 0 ? 'مدفوع جزئياً' : 'متأخر',
        });
      });
    }
  }
  return items;
}

export interface ReportExportDataset {
  reportType: ReportType;
  activeReportLabel: string;
  selectedYear: number | 'all';
  fromDate: string;
  toDate: string;
  groupLabel: string;
  memberLabel: string;
  statusFilter: string;
  expenseCategoryFilter?: ExpenseCategory | 'all';
  qittaIdFilter?: string;
  dueTypeFilter?: 'all' | DueType;
  cashDirectionFilter?: 'all' | CashTransactionDirection;
  cashCategoryFilter?: 'all' | CashTransactionCategory;
  isGroupLeader: boolean;
  isQittaManager?: boolean;
  settings: FundSettings;
  currentUser: SystemUser;
  selectedFieldIds: string[];
  activeConfig?: YearConfig;
  yearConfigs?: YearConfig[];
  scopedGroups: Group[];
  scopedMembers: Member[];
  allMembers: Member[];
  subscriptions: MemberYearSubscription[];
  dues?: Due[];
  memberSubRows: MemberSubReportRow[];
  overdueSubRows: MemberSubReportRow[];
  overdueDueItems?: OverdueDueReportItem[];
  filteredPayments: PaymentRecord[];
  filteredExpenses: Expense[];
  filteredCashTransactions?: CashTransaction[];
  filteredQittat: Qitta[];
  filteredQittaPayments?: QittaPayment[];
  filteredMarriageAids: MarriageAid[];
  marriageAidDisbursements?: MarriageAidDisbursement[];
  totalCollectedPayments: number;
  totalExpensesVal: number;
  totalOverdueRemaining: number;
  totalQittatCollected: number;
  totalMarriageDisbursed: number;
  netFundBalance: number;
  selectedYearNetFlow?: number;
  openingBalance?: number;
  totalActualIncome?: number;
  totalActualExpense?: number;
  statementMember: Member | null;
  statementData: {
    memSubs: {
      cfg: YearConfig;
      sub: MemberYearSubscription;
      totals: ReturnType<typeof computeMemberYearTotals>;
    }[];
    memPayments: PaymentRecord[];
    memQittat: { qitta: Qitta; participant: Qitta['participants'][number] }[];
    memMarriageAids: MarriageAid[];
    totalDue: number;
    totalPaid: number;
    totalRemaining: number;
  } | null;
}

export function buildScopedReportDataset(params: {
  reportType: ReportType;
  currentUser: SystemUser;
  settings: FundSettings;
  members: Member[];
  groups: Group[];
  yearConfigs: YearConfig[];
  subscriptions: MemberYearSubscription[];
  dues?: Due[];
  payments: PaymentRecord[];
  expenses: Expense[];
  cashTransactions?: CashTransaction[];
  qittat: Qitta[];
  qittaPayments?: QittaPayment[];
  marriageAids: MarriageAid[];
  marriageAidDisbursements?: MarriageAidDisbursement[];
  selectedYear: number | 'all';
  selectedGroupId: string;
  selectedMemberId: string;
  statusFilter: string;
  fromDate: string;
  toDate: string;
  selectedFieldIds?: string[];
  expenseCategoryFilter?: ExpenseCategory | 'all';
  qittaIdFilter?: string;
  dueTypeFilter?: 'all' | DueType;
  cashDirectionFilter?: 'all' | CashTransactionDirection;
  cashCategoryFilter?: 'all' | CashTransactionCategory;
  sourceModule?: 'reports' | 'qittat-module';
}): ReportExportDataset {
  const access = assertReportAccess(
    params.currentUser,
    params.reportType,
    params.selectedGroupId,
    { sourceModule: params.sourceModule }
  );
  if (!access.ok) {
    throw new Error(access.error);
  }

  const isGroupLeader = params.currentUser.role === 'رئيس المجموعة';
  const isQittaManager = params.currentUser.role === 'مسؤول القطات';
  const effectiveGroupId = access.effectiveGroupId;

  const activeReportLabel =
    REPORT_OPTIONS.find((r) => r.id === params.reportType)?.label ?? 'التقرير المالي';

  const activeConfig =
    params.selectedYear === 'all'
      ? params.yearConfigs[0]
      : params.yearConfigs.find((y) => y.year === params.selectedYear) ?? params.yearConfigs[0];

  const scopedGroups =
    effectiveGroupId === 'all'
      ? params.groups
      : params.groups.filter((g) => g.id === effectiveGroupId);

  const scopedMembers = isQittaManager
    ? []
    : params.members.filter((m) => {
        const matchGrp = effectiveGroupId === 'all' || m.groupId === effectiveGroupId;
        const matchMem = params.selectedMemberId === 'all' || m.id === params.selectedMemberId;
        const matchStatus =
          params.reportType === 'members'
            ? params.statusFilter === 'all' ||
              m.subscriptionStatus === params.statusFilter ||
              m.memberStatus === params.statusFilter
            : params.statusFilter === 'all' ||
              params.reportType !== 'annual-subs' ||
              m.subscriptionStatus === params.statusFilter;
        const matchAge = isEligibleForFund(m.birthDate);
        return matchGrp && matchMem && matchStatus && matchAge;
      });

  const memberIdsInScope = new Set(scopedMembers.map((m) => m.id));

  const inDateRange = (dateStr?: string) => {
    if (!dateStr || dateStr === '—') return true;
    const afterFrom = !params.fromDate || dateStr >= params.fromDate;
    const beforeTo = !params.toDate || dateStr <= params.toDate;
    return afterFrom && beforeTo;
  };

  const filteredPayments = isQittaManager
    ? []
    : params.payments.filter((p) => {
        const matchScope = memberIdsInScope.has(p.memberId);
        const matchYear = params.selectedYear === 'all' || p.year === params.selectedYear;
        const matchDate = inDateRange(p.date);
        if (params.reportType === 'payments' && params.statusFilter === 'معكوس') {
          return (
            matchScope &&
            matchYear &&
            matchDate &&
            Boolean(p.isReversed || p.entryType === 'reversal' || p.status === 'معكوس')
          );
        }
        if (!isEffectivePayment(p)) return false;
        if (params.reportType !== 'payments' || params.statusFilter === 'all') {
          return matchScope && matchYear && matchDate;
        }
        const matchStatus =
          p.status === params.statusFilter ||
          (params.statusFilter === 'مسدد' && p.status === 'مكتمل') ||
          (params.statusFilter === 'مسدد جزئياً' && p.status === 'مدفوع جزئياً');
        return matchScope && matchYear && matchDate && matchStatus;
      });

  const filteredExpenses =
    isGroupLeader || isQittaManager
      ? []
      : params.expenses.filter((e) => {
          if (params.reportType === 'expenses' && params.statusFilter === 'معكوس') {
            if (!isExpenseReversed(e)) return false;
          } else if (!isActiveExpense(e)) {
            return false;
          }
          const matchYear = params.selectedYear === 'all' || e.year === params.selectedYear;
          const matchDate = inDateRange(e.date);
          const matchCat =
            !params.expenseCategoryFilter ||
            params.expenseCategoryFilter === 'all' ||
            e.category === params.expenseCategoryFilter;
          return matchYear && matchDate && matchCat;
        });

  const qittaIdFilter = params.qittaIdFilter || 'all';
  const filteredQittat = isGroupLeader
    ? []
    : params.qittat.filter((q) => {
        if (qittaIdFilter !== 'all' && q.id !== qittaIdFilter) return false;
        const matchDate = inDateRange(q.billDate || q.createdAt);
        const matchMember =
          params.selectedMemberId === 'all' ||
          q.participants.some((pt) => pt.memberId === params.selectedMemberId);
        const normalized = normalizeQittaStatus(q.status);
        const matchStatus =
          params.reportType !== 'qittat' ||
          params.statusFilter === 'all' ||
          normalized === params.statusFilter ||
          q.status === params.statusFilter;
        return matchDate && matchMember && matchStatus;
      });

  const matchedQittaIds = new Set(filteredQittat.map((q) => q.id));
  const filteredQittaPayments = isGroupLeader
    ? []
    : (params.qittaPayments ?? []).filter((qp) => {
        if (qp.entryType === 'reversal') return false;
        if (qittaIdFilter !== 'all' && qp.qittaId !== qittaIdFilter) return false;
        if (!matchedQittaIds.has(qp.qittaId)) return false;
        if (params.selectedMemberId !== 'all' && qp.memberId !== params.selectedMemberId) {
          return false;
        }
        return inDateRange(qp.paymentDate);
      });

  const disbList = params.marriageAidDisbursements ?? [];
  const filteredMarriageAids =
    isGroupLeader || isQittaManager
      ? []
      : params.marriageAids.filter((a) => {
          const resolved = resolveAidMemberDetails(a, params.members);
          const matchGroup =
            effectiveGroupId === 'all' || resolved.groupId === effectiveGroupId;
          const matchMem =
            params.selectedMemberId === 'all' || a.memberId === params.selectedMemberId;
          if (!matchGroup || !matchMem) return false;

          const reqDate = a.dueDate;
          const disbDate = a.lastDisbursementDate || a.disbursementDate;
          const matchDate =
            inDateRange(reqDate) || (Boolean(disbDate && disbDate !== '—') && inDateRange(disbDate));

          const matchYear =
            params.selectedYear === 'all' ||
            reqDate?.startsWith(`${params.selectedYear}-`) ||
            (disbDate && disbDate !== '—' && disbDate.startsWith(`${params.selectedYear}-`));

          const computed = computeMarriageAidAmounts(a, disbList);
          const matchStatus =
            params.reportType !== 'marriage-aid' ||
            params.statusFilter === 'all' ||
            computed.canonicalStatus === params.statusFilter ||
            a.status === params.statusFilter;

          return matchDate && matchYear && matchStatus;
        });

  const annotatedCash =
    isGroupLeader || isQittaManager
      ? []
      : annotateCashTransactionsRunningBalance(params.cashTransactions ?? []);

  const cashDirFilter = params.cashDirectionFilter || 'all';
  const cashCatFilter = params.cashCategoryFilter || 'all';
  const filteredCashTransactions = annotatedCash.filter((tx) => {
    // Strictly isolate Qittat from general fund cash ledger
    if (tx.category === 'qitta' || tx.sourceType === 'qitta') return false;
    if (params.selectedYear !== 'all' && tx.year !== params.selectedYear) return false;
    if (cashDirFilter !== 'all' && tx.direction !== cashDirFilter) return false;
    if (cashCatFilter !== 'all' && tx.category !== cashCatFilter) return false;
    if (params.selectedMemberId !== 'all' && tx.memberId !== params.selectedMemberId) return false;
    return inDateRange(tx.date);
  });

  const targetConfigs =
    params.selectedYear === 'all'
      ? params.yearConfigs
      : params.yearConfigs.filter((y) => y.year === params.selectedYear);

  const memberSubRows: MemberSubReportRow[] = [];
  if (!isQittaManager) {
    scopedMembers.forEach((m) => {
      targetConfigs.forEach((cfg) => {
        const sub = params.subscriptions.find(
          (s) => s.memberId === m.id && s.year === cfg.year
        );
        if (!sub && params.selectedYear === 'all' && !(params.dues ?? []).some((d) => d.memberId === m.id && d.year === cfg.year)) {
          return;
        }
        const duesSummary = computeMemberYearDuesSummary({
          memberId: m.id,
          year: cfg.year,
          dues: params.dues ?? [],
          config: cfg,
          yearConfigs: params.yearConfigs,
          fallbackSubscription: sub,
        });
        const fallbackTotals = computeMemberYearTotals(sub, cfg, params.yearConfigs);
        const totals = duesSummary.hasGeneratedDues
          ? {
              ...fallbackTotals,
              foundingDue: duesSummary.foundingDue,
              foundingPaid: duesSummary.foundingPaid,
              foundingRemaining: duesSummary.foundingRemaining,
              monthsDue: duesSummary.monthsDue,
              monthsPaid: duesSummary.monthsPaid,
              monthsRemaining: duesSummary.monthsRemaining,
              monthPaidAmounts: duesSummary.monthPaidAmounts,
              totalDue: duesSummary.totalDue,
              totalPaid: duesSummary.totalPaid,
              remaining: duesSummary.remaining,
            }
          : fallbackTotals;

        if (params.reportType === 'annual-subs' && params.statusFilter !== 'all') {
          const st =
            toHalalas(totals.remaining) === 0
              ? 'مسدد'
              : toHalalas(totals.totalPaid) > 0
                ? 'مسدد جزئياً'
                : 'متأخر';
          if (st !== params.statusFilter) return;
        }
        memberSubRows.push({ member: m, year: cfg.year, config: cfg, sub, totals });
      });
    });
  }

  const overdueSubRows = memberSubRows.filter((r) =>
    isSubscriptionRowOverdue(r.sub, r.totals, r.year, params.yearConfigs)
  );

  const overdueDueItems = buildOverdueDueItems({
    dues: params.dues ?? [],
    scopedMembers,
    yearConfigs: params.yearConfigs,
    selectedYear: params.selectedYear,
    dueTypeFilter: params.dueTypeFilter ?? 'all',
    fallbackMemberSubRows: memberSubRows,
  });

  const totalCollectedPayments = sumEffectivePayments(filteredPayments);
  const totalExpensesVal = addCurrency(...filteredExpenses.map((e) => e.amount));
  const totalOverdueRemaining =
    overdueDueItems.length > 0
      ? addCurrency(...overdueDueItems.map((i) => i.amountRemaining))
      : addCurrency(...overdueSubRows.map((r) => r.totals.remaining));
  const totalQittatCollected = addCurrency(
    ...filteredQittat
      .filter((q) => normalizeQittaStatus(q.status) !== 'ملغاة')
      .map((q) => computeQittaFinancialSummary(q).collectedAmount)
  );
  const totalMarriageDisbursed = addCurrency(
    ...filteredMarriageAids.map(
      (a) => computeMarriageAidAmounts(a, disbList).disbursedAmount
    )
  );

  const unifiedFundBalance = computeUnifiedFundBalance({
    payments: params.payments,
    expenses: params.expenses,
    cashTransactions: params.cashTransactions ?? [],
    marriageAids: params.marriageAids,
    marriageAidDisbursements: disbList,
    selectedYear: typeof params.selectedYear === 'number' ? params.selectedYear : undefined,
  });

  const statementMember =
    isQittaManager
      ? null
      : params.selectedMemberId !== 'all'
        ? params.members.find(
            (m) =>
              m.id === params.selectedMemberId &&
              (effectiveGroupId === 'all' || m.groupId === effectiveGroupId)
          ) ?? null
        : scopedMembers[0] ?? null;

  const statementData = (() => {
    if (!statementMember) return null;
    const memSubs = params.yearConfigs
      .filter((cfg) => params.selectedYear === 'all' || cfg.year === params.selectedYear)
      .map((cfg) => {
        const sub = params.subscriptions.find(
          (s) => s.memberId === statementMember.id && s.year === cfg.year
        );
        const duesSummary = computeMemberYearDuesSummary({
          memberId: statementMember.id,
          year: cfg.year,
          dues: params.dues ?? [],
          config: cfg,
          yearConfigs: params.yearConfigs,
          fallbackSubscription: sub,
        });
        if (!sub && !duesSummary.hasGeneratedDues) return null;
        const resolvedSub: MemberYearSubscription = sub ?? {
          memberId: statementMember.id,
          year: cfg.year,
          foundingStatus: duesSummary.foundingStatus,
          foundingPaidAmount: duesSummary.foundingPaid,
          months: duesSummary.monthStatuses,
          monthPaidAmounts: duesSummary.monthPaidAmounts,
        };
        const baseTotals = computeMemberYearTotals(resolvedSub, cfg, params.yearConfigs);
        const totals = duesSummary.hasGeneratedDues
          ? {
              ...baseTotals,
              foundingDue: duesSummary.foundingDue,
              foundingPaid: duesSummary.foundingPaid,
              foundingRemaining: duesSummary.foundingRemaining,
              monthsDue: duesSummary.monthsDue,
              monthsPaid: duesSummary.monthsPaid,
              monthsRemaining: duesSummary.monthsRemaining,
              monthPaidAmounts: duesSummary.monthPaidAmounts,
              totalDue: duesSummary.totalDue,
              totalPaid: duesSummary.totalPaid,
              remaining: duesSummary.remaining,
            }
          : baseTotals;
        return { cfg, sub: resolvedSub, totals };
      })
      .filter(Boolean) as {
      cfg: YearConfig;
      sub: MemberYearSubscription;
      totals: ReturnType<typeof computeMemberYearTotals>;
    }[];

    const memPayments = params.payments.filter(
      (p) =>
        p.memberId === statementMember.id &&
        (params.selectedYear === 'all' || p.year === params.selectedYear) &&
        inDateRange(p.date)
    );
    const memQittat = isGroupLeader
      ? []
      : params.qittat
          .map((q) => {
            const pt = q.participants.find((p) => p.memberId === statementMember.id);
            return pt ? { qitta: q, participant: pt } : null;
          })
          .filter(Boolean) as { qitta: Qitta; participant: Qitta['participants'][number] }[];

    const memMarriageAids = isGroupLeader
      ? []
      : params.marriageAids.filter((a) => a.memberId === statementMember.id);

    const activeStatementSubs = memSubs.filter(
      (s) =>
        params.selectedYear !== 'all' ||
        !isFutureScheduledYear(s.cfg.year, params.yearConfigs) ||
        toHalalas(s.totals.totalPaid) > 0 ||
        isSubscriptionRowOverdue(s.sub, s.totals, s.cfg.year, params.yearConfigs)
    );

    return {
      memSubs,
      memPayments,
      memQittat,
      memMarriageAids,
      totalDue: addCurrency(...activeStatementSubs.map((s) => s.totals.totalDue)),
      totalPaid: addCurrency(...memSubs.map((s) => s.totals.totalPaid)),
      totalRemaining: addCurrency(...activeStatementSubs.map((s) => s.totals.remaining)),
    };
  })();

  const authorizedFieldIds = filterAuthorizedFieldIds(
    params.currentUser,
    params.reportType,
    params.selectedFieldIds ??
      getDefaultFieldIds(params.reportType, isGroupLeader, { isQittaManager })
  );

  const groupLabel =
    effectiveGroupId === 'all'
      ? 'جميع المجموعات'
      : params.groups.find((g) => g.id === effectiveGroupId)?.name ?? 'مجموعة محددة';

  const memberLabel =
    params.selectedMemberId === 'all'
      ? 'جميع الأعضاء'
      : params.members.find((m) => m.id === params.selectedMemberId)?.name ?? 'عضو محدد';

  return {
    reportType: params.reportType,
    activeReportLabel,
    selectedYear: params.selectedYear,
    fromDate: params.fromDate,
    toDate: params.toDate,
    groupLabel,
    memberLabel,
    statusFilter: params.statusFilter,
    expenseCategoryFilter: params.expenseCategoryFilter,
    qittaIdFilter,
    dueTypeFilter: params.dueTypeFilter,
    cashDirectionFilter: cashDirFilter,
    cashCategoryFilter: cashCatFilter,
    isGroupLeader,
    isQittaManager,
    settings: params.settings,
    currentUser: params.currentUser,
    selectedFieldIds: authorizedFieldIds,
    activeConfig,
    yearConfigs: params.yearConfigs,
    scopedGroups,
    scopedMembers,
    allMembers: isQittaManager ? [] : params.members,
    subscriptions: isQittaManager ? [] : params.subscriptions,
    dues: isQittaManager ? [] : params.dues,
    memberSubRows,
    overdueSubRows,
    overdueDueItems,
    filteredPayments,
    filteredExpenses,
    filteredCashTransactions,
    filteredQittat,
    filteredQittaPayments,
    filteredMarriageAids,
    marriageAidDisbursements: disbList,
    totalCollectedPayments,
    totalExpensesVal,
    totalOverdueRemaining,
    totalQittatCollected,
    totalMarriageDisbursed,
    netFundBalance: unifiedFundBalance.currentBalance,
    selectedYearNetFlow: unifiedFundBalance.selectedYearNetFlow,
    openingBalance: unifiedFundBalance.openingBalance,
    totalActualIncome: unifiedFundBalance.totalActualIncome,
    totalActualExpense: unifiedFundBalance.totalActualExpense,
    statementMember,
    statementData,
  };
}

// ==================== DYNAMIC EXCEL + VECTOR PDF PAYLOAD BUILDER ====================

export interface DynamicReportPayload {
  filename: string;
  sheetName: string;
  title: string;
  metaLines: string[];
  summaryRows: ExcelSummaryRow[];
  headers: string[];
  rows: (string | number)[][];
  totalsRow?: (string | number)[];
  columnTypes?: ExcelColumnType[];
  extraSheets?: ReportExcelSheet[];
  recordCount: number;
  hasPii: boolean;
}

const CASH_CATEGORY_LABELS: Record<string, string> = {
  subscription: 'اشتراكات',
  general_expense: 'مصروفات عامة',
  marriage_aid: 'معونة زواج',
  qitta: 'قطات',
  other: 'أخرى',
};

const has = (ids: string[], id: string) => ids.includes(id);

function getSubStatusText(r: MemberSubReportRow, yearConfigs?: YearConfig[]): string {
  const isFutureUntouched =
    isFutureScheduledYear(r.year, yearConfigs) &&
    toHalalas(r.totals.totalPaid) === 0 &&
    !isSubscriptionRowOverdue(r.sub, r.totals, r.year, yearConfigs);
  if (toHalalas(r.totals.remaining) === 0) return 'مسدد';
  if (isFutureUntouched) return 'قادم';
  return toHalalas(r.totals.totalPaid) > 0 ? 'مسدد جزئياً' : 'متأخر';
}

function formatPaymentAllocations(p: PaymentRecord, cur: string): string {
  if (p.allocations && p.allocations.length > 0) {
    return p.allocations
      .map((a) => `${a.label}: ${a.allocatedAmount} ${cur}`)
      .join(' | ');
  }
  return p.monthsLabel || '—';
}

export function buildDynamicExcelPayload(data: ReportExportDataset): DynamicReportPayload {
  const ids = filterAuthorizedFieldIds(
    data.currentUser,
    data.reportType,
    data.selectedFieldIds
  );
  const yearLabel = data.selectedYear === 'all' ? 'جميع السنوات' : String(data.selectedYear);
  const cur = data.settings.currency || 'ر.س';
  const periodLabel = data.fromDate
    ? `من ${data.fromDate} إلى ${data.toDate || getTodayIsoDate()}`
    : `حتى ${data.toDate || getTodayIsoDate()}`;

  const metaLines = [
    `الجهة: ${data.settings.fundName} – ${data.settings.subName}`,
    `نوع التقرير: ${data.activeReportLabel}`,
    `السنة المالية: ${yearLabel} | الفترة: ${periodLabel}`,
    `النطاق: ${data.groupLabel} · ${data.memberLabel}${data.statusFilter !== 'all' ? ` · الحالة: ${data.statusFilter}` : ''}`,
    `تاريخ الإصدار: ${getTodayArabicDate()} | المُصدر: ${data.currentUser.name}`,
  ];

  const includeKpis =
    data.reportType !== 'comprehensive' || has(ids, 'fin_kpis');

  const summaryRows: ExcelSummaryRow[] = includeKpis
    ? data.reportType === 'qittat'
      ? (() => {
          const nonCancelled = data.filteredQittat.filter(
            (q) => normalizeQittaStatus(q.status) !== 'ملغاة'
          );
          const req = addCurrency(...nonCancelled.map((q) => q.totalAmount));
          const col = addCurrency(
            ...nonCancelled.map((q) => computeQittaFinancialSummary(q).collectedAmount)
          );
          const rem = addCurrency(
            ...nonCancelled.map((q) => computeQittaFinancialSummary(q).remainingAmount)
          );
          return [
            { label: 'عدد القطات الفعالة', value: nonCancelled.length },
            { label: `إجمالي المطلوب (${cur})`, value: req },
            { label: `إجمالي المحصل (${cur})`, value: col },
            { label: `إجمالي المتبقي (${cur})`, value: rem },
          ];
        })()
      : data.isGroupLeader
        ? [
            { label: 'عدد الأعضاء المشمولين', value: data.scopedMembers.length },
            { label: `إجمالي التحصيل (${cur})`, value: data.totalCollectedPayments },
            { label: `إجمالي المتأخرات (${cur})`, value: data.totalOverdueRemaining },
          ]
        : [
            { label: 'عدد الأعضاء المشمولين', value: data.scopedMembers.length },
            { label: `إجمالي التحصيل (${cur})`, value: data.totalCollectedPayments },
            { label: `إجمالي المصروفات (${cur})`, value: data.totalExpensesVal },
            { label: `الرصيد النقدي التراكمي للصندوق (${cur})`, value: data.netFundBalance },
          ]
    : [];

  let headers: string[] = [];
  let rows: (string | number)[][] = [];
  let totalsRow: (string | number)[] | undefined;
  let columnTypes: ExcelColumnType[] | undefined;
  const extraSheets: ReportExcelSheet[] = [];

  const groupLeaderById = new Map(
    data.scopedGroups.map((g) => [g.id, g.leaderName])
  );

  if (data.reportType === 'comprehensive') {
    headers = ['البند المالي', 'الوصف التفصيلي', `القيمة (${cur})`, 'التصنيف'];
    columnTypes = ['text', 'text', 'currency', 'text'];
    if (has(ids, 'fin_revenue')) {
      rows.push([
        'إيرادات الاشتراكات والتأسيس',
        `مجموع المدفوعات المسجلة (${data.filteredPayments.length} عملية)`,
        data.totalCollectedPayments,
        'إيراد',
      ]);
    }
    if (has(ids, 'fin_overdue')) {
      const overdueCount = data.overdueDueItems?.length ?? data.overdueSubRows.length;
      rows.push([
        'الاشتراكات المتأخرة قيد التحصيل',
        `رصيد المستحقات المتبقية فعلياً (${overdueCount} بند)`,
        data.totalOverdueRemaining,
        'مستحق',
      ]);
    }
    if (!data.isGroupLeader && has(ids, 'qittat_summary')) {
      const nonCancelledCount = data.filteredQittat.filter(
        (q) => normalizeQittaStatus(q.status) !== 'ملغاة'
      ).length;
      rows.push([
        'متحصلات القطات المشتركة (حساب مستقل)',
        `إجمالي المحصل في ${nonCancelledCount} قطات نشطة/مكتملة (لا تدخل في رصيد الصندوق)`,
        data.totalQittatCollected,
        'تشاركي مستقل',
      ]);
    }
    if (!data.isGroupLeader && has(ids, 'fin_expenses')) {
      rows.push([
        'المصروفات التشغيلية والإدارية',
        `إجمالي ${data.filteredExpenses.length} سندات صرف نشطة`,
        data.totalExpensesVal,
        'مصروف',
      ]);
    }
    if (!data.isGroupLeader && has(ids, 'marriage_summary')) {
      rows.push([
        'معونات الزواج المصروفة فعلياً',
        'إجمالي المعونات المسلمة فعلياً للمستفيدين (دون المعتمدة غير المصروفة)',
        data.totalMarriageDisbursed,
        'منصرف',
      ]);
    }
    if (!data.isGroupLeader && has(ids, 'fin_cash_summary')) {
      rows.push([
        'الرصيد النقدي التراكمي الحالي للصندوق',
        `الرصيد الافتتاحي (0) + الإيرادات الفعلية − المصروفات النشطة − المعونات المصروفة`,
        data.netFundBalance,
        'رصيد تراكمي',
      ]);
      if (data.selectedYear !== 'all' && data.selectedYearNetFlow !== undefined) {
        rows.push([
          `صافي حركة السنة المالية ${data.selectedYear}`,
          'مؤشر مستقل لحركة السنة المختارة',
          data.selectedYearNetFlow,
          'حركة سنة',
        ]);
      }
    }
    if (rows.length === 0) {
      rows.push(['ملخص التقرير', 'تم تصدير المؤشرات الرئيسية فقط', data.netFundBalance, 'عام']);
    }

    if (!data.isGroupLeader && has(ids, 'fin_expense_details') && data.filteredExpenses.length > 0) {
      extraSheets.push({
        sheetName: 'تفاصيل المصروفات',
        title: `${data.settings.fundName} | تفاصيل عمليات الصرف`,
        headers: ['رقم العملية', 'العنوان', 'التصنيف', 'السنة', `المبلغ (${cur})`, 'التاريخ'],
        columnTypes: ['text', 'text', 'text', 'integer', 'currency', 'date'],
        rows: data.filteredExpenses.map((e) => [
          e.operationNumber,
          e.title,
          e.category,
          e.year,
          e.amount,
          e.date,
        ]),
        totalsRow: ['الإجمالي', `${data.filteredExpenses.length} سند`, '', '', data.totalExpensesVal, ''],
      });
    }

    if (has(ids, 'subs_monthly_overview') && data.activeConfig) {
      extraSheets.push({
        sheetName: 'الالتزام الشهري',
        title: `${data.settings.fundName} | ملخص الأشهر الاثني عشر (${data.activeConfig.year})`,
        headers: ['الشهر', `الاشتراك الشهري (${cur})`, 'المسددون', 'غير المسددين', 'نسبة الالتزام'],
        columnTypes: ['text', 'currency', 'integer', 'integer', 'text'],
        rows: ARABIC_MONTHS.slice(0, data.activeConfig.monthsCount).map((m, idx) => {
          const paidCnt = data.scopedMembers.filter((mem) => {
            const summary = computeMemberYearDuesSummary({
              memberId: mem.id,
              year: data.activeConfig!.year,
              dues: data.dues ?? [],
              config: data.activeConfig,
              yearConfigs: data.yearConfigs,
              fallbackSubscription: data.subscriptions.find(
                (s) => s.memberId === mem.id && s.year === data.activeConfig!.year
              ),
            });
            return summary.monthStatuses[idx] === 'paid';
          }).length;
          const total = data.scopedMembers.length;
          const pct = total > 0 ? Math.round((paidCnt / total) * 100) : 0;
          return [m, data.activeConfig!.monthlyFee, paidCnt, total - paidCnt, `${pct}%`];
        }),
      });
    }

    if (has(ids, 'members_roster')) {
      extraSheets.push({
        sheetName: 'كشف الأعضاء',
        title: `${data.settings.fundName} | كشف الأعضاء المشمولين`,
        headers: ['التسلسل', 'الاسم', 'المجموعة', 'تاريخ الميلاد', 'تاريخ الانضمام', 'الحالة'],
        columnTypes: ['integer', 'text', 'text', 'date', 'date', 'text'],
        rows: data.scopedMembers.map((m) => [
          m.serial,
          m.name,
          m.groupName,
          m.birthDate,
          m.joinDate,
          m.subscriptionStatus,
        ]),
      });
    }

    if (has(ids, 'groups_summary')) {
      extraSheets.push({
        sheetName: 'المجموعات',
        title: `${data.settings.fundName} | ملخص المجموعات`,
        headers: ['اسم المجموعة', 'رئيس المجموعة', 'عدد الأعضاء', 'تاريخ الإنشاء'],
        columnTypes: ['text', 'text', 'integer', 'date'],
        rows: data.scopedGroups.map((g) => [
          g.name,
          g.leaderName,
          data.allMembers.filter((m) => m.groupId === g.id).length,
          g.createdAt,
        ]),
      });
    }
  } else if (data.reportType === 'members') {
    // Strictly 1 row per member (no multi-year duplication)
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (m: Member) => string | number;
      sum?: 'due' | 'paid' | 'rem';
    }[] = [];

    const memberFinancialTotals = new Map<
      string,
      { totalDue: number; totalPaid: number; remaining: number }
    >();
    data.scopedMembers.forEach((m) => {
      const mRows = data.memberSubRows.filter((r) => r.member.id === m.id);
      const activeRows = mRows.filter(
        (r) =>
          !isFutureScheduledYear(r.year, data.yearConfigs) ||
          toHalalas(r.totals.totalPaid) > 0 ||
          isSubscriptionRowOverdue(r.sub, r.totals, r.year, data.yearConfigs)
      );
      memberFinancialTotals.set(m.id, {
        totalDue: addCurrency(...activeRows.map((r) => r.totals.totalDue)),
        totalPaid: addCurrency(...mRows.map((r) => r.totals.totalPaid)),
        remaining: addCurrency(...activeRows.map((r) => r.totals.remaining)),
      });
    });

    if (has(ids, 'mem_serial')) cols.push({ header: 'التسلسل', type: 'integer', getVal: (m) => m.serial });
    if (has(ids, 'mem_name')) cols.push({ header: 'اسم العضو', type: 'text', getVal: (m) => m.name });
    if (has(ids, 'mem_national_id')) cols.push({ header: 'رقم الهوية', type: 'text', getVal: (m) => m.nationalId });
    if (has(ids, 'mem_birth_date')) cols.push({ header: 'تاريخ الميلاد', type: 'date', getVal: (m) => m.birthDate });
    if (has(ids, 'mem_group')) {
      cols.push({ header: 'المجموعة', type: 'text', getVal: (m) => m.groupName });
      cols.push({
        header: 'رئيس المجموعة',
        type: 'text',
        getVal: (m) => groupLeaderById.get(m.groupId) ?? '—',
      });
    }
    if (has(ids, 'mem_join_date')) cols.push({ header: 'تاريخ الانضمام', type: 'date', getVal: (m) => m.joinDate });
    if (has(ids, 'mem_status')) {
      cols.push({ header: 'حالة العضوية', type: 'text', getVal: (m) => m.memberStatus });
      cols.push({ header: 'حالة الاشتراك', type: 'text', getVal: (m) => m.subscriptionStatus });
    }
    if (has(ids, 'mem_financials')) {
      cols.push({
        header: `إجمالي المستحق (${cur})`,
        type: 'currency',
        getVal: (m) => memberFinancialTotals.get(m.id)?.totalDue ?? 0,
        sum: 'due',
      });
      cols.push({
        header: `إجمالي المسدد (${cur})`,
        type: 'currency',
        getVal: (m) => memberFinancialTotals.get(m.id)?.totalPaid ?? 0,
        sum: 'paid',
      });
      cols.push({
        header: `المتبقي (${cur})`,
        type: 'currency',
        getVal: (m) => memberFinancialTotals.get(m.id)?.remaining ?? 0,
        sum: 'rem',
      });
    }

    if (cols.length === 0) cols.push({ header: 'اسم العضو', type: 'text', getVal: (m) => m.name });

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = data.scopedMembers.map((m) => cols.map((c) => c.getVal(m)));
    totalsRow = cols.map((c, idx) => {
      if (idx === 0) return 'الإجمالي';
      if (c.sum === 'due') {
        return addCurrency(...data.scopedMembers.map((m) => memberFinancialTotals.get(m.id)?.totalDue ?? 0));
      }
      if (c.sum === 'paid') {
        return addCurrency(...data.scopedMembers.map((m) => memberFinancialTotals.get(m.id)?.totalPaid ?? 0));
      }
      if (c.sum === 'rem') {
        return addCurrency(...data.scopedMembers.map((m) => memberFinancialTotals.get(m.id)?.remaining ?? 0));
      }
      return '';
    });
  } else if (data.reportType === 'annual-subs') {
    const target = data.memberSubRows;
    const monthsCount = data.activeConfig?.monthsCount ?? 12;
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (r: MemberSubReportRow) => string | number;
      sumKey?: 'founding' | 'monthly' | 'due' | 'paid' | 'rem';
    }[] = [];

    if (has(ids, 'mem_name')) cols.push({ header: 'اسم العضو', type: 'text', getVal: (r) => r.member.name });
    if (has(ids, 'mem_national_id')) cols.push({ header: 'رقم الهوية', type: 'text', getVal: (r) => r.member.nationalId });
    if (has(ids, 'mem_group')) cols.push({ header: 'المجموعة', type: 'text', getVal: (r) => r.member.groupName });
    if (has(ids, 'sub_year')) cols.push({ header: 'السنة', type: 'integer', getVal: (r) => r.year });
    if (has(ids, 'sub_founding')) {
      cols.push({
        header: `التأسيس (${cur})`,
        type: 'currency',
        getVal: (r) => r.totals.foundingPaid,
        sumKey: 'founding',
      });
    }
    if (has(ids, 'sub_monthly')) {
      cols.push({
        header: `الشهري المحصل (${cur})`,
        type: 'currency',
        getVal: (r) => subtractCurrency(r.totals.totalPaid, r.totals.foundingPaid),
        sumKey: 'monthly',
      });
    }
    if (has(ids, 'sub_months_12')) {
      ARABIC_MONTHS.slice(0, monthsCount).forEach((monthName, idx) => {
        cols.push({
          header: monthName,
          type: 'currency',
          getVal: (r) => r.totals.monthPaidAmounts[idx] ?? 0,
        });
      });
    }
    if (has(ids, 'sub_due')) cols.push({ header: `المطلوب (${cur})`, type: 'currency', getVal: (r) => r.totals.totalDue, sumKey: 'due' });
    if (has(ids, 'sub_paid')) cols.push({ header: `المدفوع (${cur})`, type: 'currency', getVal: (r) => r.totals.totalPaid, sumKey: 'paid' });
    if (has(ids, 'sub_remaining')) cols.push({ header: `المتبقي (${cur})`, type: 'currency', getVal: (r) => r.totals.remaining, sumKey: 'rem' });
    if (has(ids, 'sub_status')) cols.push({ header: 'الحالة', type: 'text', getVal: (r) => getSubStatusText(r, data.yearConfigs) });

    if (cols.length === 0) cols.push({ header: 'اسم العضو', type: 'text', getVal: (r) => r.member.name });

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = target.map((r) => cols.map((c) => c.getVal(r)));
    totalsRow = cols.map((c, idx) => {
      if (idx === 0) return 'الإجمالي';
      if (c.sumKey === 'founding') return addCurrency(...target.map((r) => r.totals.foundingPaid));
      if (c.sumKey === 'monthly') {
        return addCurrency(...target.map((r) => subtractCurrency(r.totals.totalPaid, r.totals.foundingPaid)));
      }
      if (c.sumKey === 'due') return addCurrency(...target.map((r) => r.totals.totalDue));
      if (c.sumKey === 'paid') return addCurrency(...target.map((r) => r.totals.totalPaid));
      if (c.sumKey === 'rem') return addCurrency(...target.map((r) => r.totals.remaining));
      return '';
    });
  } else if (data.reportType === 'overdue') {
    const overdueItems = data.overdueDueItems ?? [];
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (item: OverdueDueReportItem) => string | number;
      sumKey?: 'due' | 'paid' | 'rem';
    }[] = [];

    if (has(ids, 'mem_name')) cols.push({ header: 'اسم العضو', type: 'text', getVal: (i) => i.memberName });
    if (has(ids, 'mem_national_id')) cols.push({ header: 'رقم الهوية', type: 'text', getVal: (i) => i.nationalId });
    if (has(ids, 'mem_group')) cols.push({ header: 'المجموعة', type: 'text', getVal: (i) => i.groupName });
    if (has(ids, 'sub_year')) cols.push({ header: 'السنة الأصلية', type: 'integer', getVal: (i) => i.year });
    if (has(ids, 'due_item_label')) cols.push({ header: 'البند المتأخر', type: 'text', getVal: (i) => i.itemLabel });
    if (has(ids, 'sub_due')) cols.push({ header: `المطلوب (${cur})`, type: 'currency', getVal: (i) => i.amountDue, sumKey: 'due' });
    if (has(ids, 'sub_paid')) cols.push({ header: `المدفوع (${cur})`, type: 'currency', getVal: (i) => i.amountPaid, sumKey: 'paid' });
    if (has(ids, 'sub_remaining')) cols.push({ header: `المتبقي (${cur})`, type: 'currency', getVal: (i) => i.amountRemaining, sumKey: 'rem' });
    if (has(ids, 'sub_status')) cols.push({ header: 'الحالة', type: 'text', getVal: (i) => i.statusLabel });

    if (cols.length === 0) cols.push({ header: 'اسم العضو', type: 'text', getVal: (i) => i.memberName });

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = overdueItems.map((item) => cols.map((c) => c.getVal(item)));
    totalsRow = cols.map((c, idx) => {
      if (idx === 0) return 'الإجمالي';
      if (c.sumKey === 'due') return addCurrency(...overdueItems.map((i) => i.amountDue));
      if (c.sumKey === 'paid') return addCurrency(...overdueItems.map((i) => i.amountPaid));
      if (c.sumKey === 'rem') return addCurrency(...overdueItems.map((i) => i.amountRemaining));
      return '';
    });
  } else if (data.reportType === 'groups') {
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (g: Group) => string | number;
      sum?: 'members' | 'due' | 'paid' | 'rem' | 'overdue';
    }[] = [];

    const getGroupMetrics = (g: Group) => {
      const gMembers = data.allMembers.filter((m) => m.groupId === g.id);
      const gSubs = data.memberSubRows.filter((r) => r.member.groupId === g.id);
      const due = addCurrency(...gSubs.map((r) => r.totals.totalDue));
      const paid = addCurrency(...gSubs.map((r) => r.totals.totalPaid));
      const rem = addCurrency(...gSubs.map((r) => r.totals.remaining));
      const overdueCnt = new Set(
        gSubs
          .filter((r) => isSubscriptionRowOverdue(r.sub, r.totals, r.year, data.yearConfigs))
          .map((r) => r.member.id)
      ).size;
      return { gMembers, due, paid, rem, overdueCnt };
    };

    if (has(ids, 'grp_name')) cols.push({ header: 'اسم المجموعة', type: 'text', getVal: (g) => g.name });
    if (has(ids, 'grp_leader')) cols.push({ header: 'رئيس المجموعة', type: 'text', getVal: (g) => g.leaderName });
    if (has(ids, 'grp_members_count')) {
      cols.push({ header: 'عدد الأعضاء', type: 'integer', getVal: (g) => getGroupMetrics(g).gMembers.length, sum: 'members' });
    }
    if (has(ids, 'grp_due')) {
      cols.push({ header: `المطلوب (${cur})`, type: 'currency', getVal: (g) => getGroupMetrics(g).due, sum: 'due' });
    }
    if (has(ids, 'grp_paid')) {
      cols.push({ header: `المدفوع (${cur})`, type: 'currency', getVal: (g) => getGroupMetrics(g).paid, sum: 'paid' });
    }
    if (has(ids, 'grp_remaining')) {
      cols.push({ header: `المتبقي (${cur})`, type: 'currency', getVal: (g) => getGroupMetrics(g).rem, sum: 'rem' });
    }
    if (has(ids, 'grp_overdue_count')) {
      cols.push({ header: 'عدد المتأخرين', type: 'integer', getVal: (g) => getGroupMetrics(g).overdueCnt, sum: 'overdue' });
    }
    if (cols.length === 0) cols.push({ header: 'اسم المجموعة', type: 'text', getVal: (g) => g.name });

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = data.scopedGroups.map((g) => cols.map((c) => c.getVal(g)));
    totalsRow = cols.map((c, idx) => {
      if (idx === 0) return 'الإجمالي';
      if (c.sum === 'members') return data.scopedGroups.reduce((s, g) => s + getGroupMetrics(g).gMembers.length, 0);
      if (c.sum === 'due') return addCurrency(...data.scopedGroups.map((g) => getGroupMetrics(g).due));
      if (c.sum === 'paid') return addCurrency(...data.scopedGroups.map((g) => getGroupMetrics(g).paid));
      if (c.sum === 'rem') return addCurrency(...data.scopedGroups.map((g) => getGroupMetrics(g).rem));
      if (c.sum === 'overdue') return data.scopedGroups.reduce((s, g) => s + getGroupMetrics(g).overdueCnt, 0);
      return '';
    });

    if (has(ids, 'grp_members_list')) {
      extraSheets.push({
        sheetName: 'أعضاء المجموعات',
        title: `${data.settings.fundName} | قائمة الأعضاء التابعين للمجموعات`,
        headers: ['المجموعة', 'رئيس المجموعة', 'اسم العضو', 'حالة العضوية', 'حالة الاشتراك'],
        columnTypes: ['text', 'text', 'text', 'text', 'text'],
        rows: data.scopedGroups.flatMap((g) =>
          data.allMembers
            .filter((m) => m.groupId === g.id)
            .map((m) => [g.name, g.leaderName, m.name, m.memberStatus, m.subscriptionStatus])
        ),
      });
    }
  } else if (data.reportType === 'monthly-subs' && data.activeConfig) {
    const cfg = data.activeConfig;
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (month: string, idx: number) => string | number;
    }[] = [];
    const getMonthRow = (idx: number) => {
      const paidCnt = data.scopedMembers.filter((m) => {
        const sub = data.subscriptions.find((s) => s.memberId === m.id && s.year === cfg.year);
        const summary = computeMemberYearDuesSummary({
          memberId: m.id,
          year: cfg.year,
          dues: data.dues ?? [],
          config: cfg,
          yearConfigs: data.yearConfigs,
          fallbackSubscription: sub,
        });
        return summary.monthStatuses[idx] === 'paid';
      }).length;
      const totalCnt = data.scopedMembers.length;
      const pct = totalCnt > 0 ? Math.round((paidCnt / totalCnt) * 100) : 0;
      return { paidCnt, unpaidCnt: totalCnt - paidCnt, pct };
    };

    if (has(ids, 'mon_name')) cols.push({ header: 'الشهر', type: 'text', getVal: (m) => m });
    if (has(ids, 'mon_fee')) cols.push({ header: `قيمة الاشتراك (${cur})`, type: 'currency', getVal: () => cfg.monthlyFee });
    if (has(ids, 'mon_paid_cnt')) cols.push({ header: 'المسددون', type: 'integer', getVal: (_, i) => getMonthRow(i).paidCnt });
    if (has(ids, 'mon_unpaid_cnt')) cols.push({ header: 'جزئي / متأخر', type: 'integer', getVal: (_, i) => getMonthRow(i).unpaidCnt });
    if (has(ids, 'mon_rate')) cols.push({ header: 'نسبة الالتزام %', type: 'text', getVal: (_, i) => `${getMonthRow(i).pct}%` });
    if (cols.length === 0) cols.push({ header: 'الشهر', type: 'text', getVal: (m) => m });

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = ARABIC_MONTHS.slice(0, cfg.monthsCount).map((m, i) => cols.map((c) => c.getVal(m, i)));

    if (has(ids, 'mon_members_breakdown')) {
      extraSheets.push({
        sheetName: 'تفصيل الأشهر للأعضاء',
        title: `${data.settings.fundName} | تفصيل الأشهر الاثني عشر (${cfg.year})`,
        headers: ['العضو', 'المجموعة', ...ARABIC_MONTHS.slice(0, cfg.monthsCount)],
        columnTypes: [
          'text',
          'text',
          ...ARABIC_MONTHS.slice(0, cfg.monthsCount).map((): ExcelColumnType => 'currency'),
        ],
        rows: data.scopedMembers.map((mem) => {
          const sub = data.subscriptions.find((s) => s.memberId === mem.id && s.year === cfg.year);
          const summary = computeMemberYearDuesSummary({
            memberId: mem.id,
            year: cfg.year,
            dues: data.dues ?? [],
            config: cfg,
            yearConfigs: data.yearConfigs,
            fallbackSubscription: sub,
          });
          return [
            mem.name,
            mem.groupName,
            ...ARABIC_MONTHS.slice(0, cfg.monthsCount).map((_, i) => summary.monthPaidAmounts[i] ?? 0),
          ];
        }),
      });
    }
  } else if (data.reportType === 'payments') {
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (p: PaymentRecord) => string | number;
      sumKey?: 'due' | 'amount' | 'rem';
    }[] = [];

    if (has(ids, 'pay_receipt')) cols.push({ header: 'رقم السند', type: 'text', getVal: (p) => p.receiptNumber || p.id.slice(0, 8) });
    if (has(ids, 'pay_member')) cols.push({ header: 'العضو', type: 'text', getVal: (p) => p.memberName });
    if (has(ids, 'pay_national_id')) cols.push({ header: 'رقم الهوية', type: 'text', getVal: (p) => p.nationalId });
    if (has(ids, 'pay_group')) cols.push({ header: 'المجموعة', type: 'text', getVal: (p) => p.groupName });
    if (has(ids, 'pay_year')) cols.push({ header: 'السنة', type: 'integer', getVal: (p) => p.year });
    if (has(ids, 'pay_allocations')) cols.push({ header: 'البنود المسددة', type: 'text', getVal: (p) => formatPaymentAllocations(p, cur) });
    if (has(ids, 'pay_due')) cols.push({ header: `المطلوب (${cur})`, type: 'currency', getVal: (p) => p.dueAmount, sumKey: 'due' });
    if (has(ids, 'pay_amount')) cols.push({ header: `المدفوع (${cur})`, type: 'currency', getVal: (p) => p.amount, sumKey: 'amount' });
    if (has(ids, 'pay_remaining')) cols.push({ header: `المتبقي (${cur})`, type: 'currency', getVal: (p) => p.remainingAmount, sumKey: 'rem' });
    if (has(ids, 'pay_details')) {
      cols.push({ header: 'طريقة الدفع', type: 'text', getVal: (p) => p.paymentMethod });
      cols.push({ header: 'التاريخ', type: 'date', getVal: (p) => p.date });
      cols.push({ header: 'الحالة', type: 'text', getVal: (p) => p.status });
      cols.push({ header: 'الملاحظات', type: 'text', getVal: (p) => p.notes || '—' });
    }
    if (has(ids, 'pay_recorded_by')) cols.push({ header: 'مسجل بواسطة', type: 'text', getVal: (p) => p.recordedByName || '—' });
    if (cols.length === 0) cols.push({ header: 'العضو', type: 'text', getVal: (p) => p.memberName });

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = data.filteredPayments.map((p) => cols.map((c) => c.getVal(p)));
    totalsRow = cols.map((c, idx) => {
      if (idx === 0) return 'الإجمالي';
      if (c.sumKey === 'due') return addCurrency(...data.filteredPayments.map((p) => p.dueAmount));
      if (c.sumKey === 'amount') return sumEffectivePayments(data.filteredPayments);
      if (c.sumKey === 'rem') return addCurrency(...data.filteredPayments.map((p) => p.remainingAmount));
      return '';
    });
  } else if (data.reportType === 'expenses') {
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (e: Expense) => string | number;
      sumAmt?: boolean;
    }[] = [];

    if (has(ids, 'exp_op')) cols.push({ header: 'رقم العملية', type: 'text', getVal: (e) => e.operationNumber });
    if (has(ids, 'exp_title_cat')) {
      cols.push({ header: 'عنوان المصروف', type: 'text', getVal: (e) => e.title });
      cols.push({ header: 'السبب', type: 'text', getVal: (e) => e.reason || '—' });
      cols.push({ header: 'التصنيف', type: 'text', getVal: (e) => e.category });
    }
    if (has(ids, 'exp_year')) cols.push({ header: 'السنة', type: 'integer', getVal: (e) => e.year });
    if (has(ids, 'exp_amount')) cols.push({ header: `المبلغ (${cur})`, type: 'currency', getVal: (e) => e.amount, sumAmt: true });
    if (has(ids, 'exp_status')) {
      cols.push({ header: 'الحالة', type: 'text', getVal: (e) => (isExpenseReversed(e) ? 'معكوس' : 'نشط') });
      cols.push({ header: 'مسجل بواسطة', type: 'text', getVal: (e) => e.recordedBy || '—' });
    }
    if (has(ids, 'exp_cash_ref')) {
      cols.push({ header: 'مرجع دفتر النقدية', type: 'text', getVal: (e) => e.cashTransactionId || '—' });
    }
    if (has(ids, 'exp_date_notes')) {
      cols.push({ header: 'التاريخ', type: 'date', getVal: (e) => e.date });
      cols.push({ header: 'الملاحظات', type: 'text', getVal: (e) => e.notes || '—' });
    }
    if (cols.length === 0) cols.push({ header: 'عنوان المصروف', type: 'text', getVal: (e) => e.title });

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = data.filteredExpenses.map((e) => cols.map((c) => c.getVal(e)));
    totalsRow = cols.map((c, idx) => {
      if (idx === 0) return 'الإجمالي';
      if (c.sumAmt) return data.totalExpensesVal;
      return '';
    });
  } else if (data.reportType === 'qittat') {
    const activeNonCancelled = data.filteredQittat.filter(
      (q) => normalizeQittaStatus(q.status) !== 'ملغاة'
    );
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (q: Qitta) => string | number;
      sumKey?: 'total' | 'paid' | 'rem';
    }[] = [];

    if (has(ids, 'qit_name')) {
      cols.push({ header: 'اسم القطة', type: 'text', getVal: (q) => q.name });
      cols.push({ header: 'السبب', type: 'text', getVal: (q) => q.reason });
    }
    if (has(ids, 'qit_date')) cols.push({ header: 'التاريخ', type: 'date', getVal: (q) => q.billDate || q.createdAt });
    if (has(ids, 'qit_total')) cols.push({ header: `المبلغ الإجمالي (${cur})`, type: 'currency', getVal: (q) => q.totalAmount, sumKey: 'total' });
    if (has(ids, 'qit_paid_rem')) {
      cols.push({
        header: `المحصل (${cur})`,
        type: 'currency',
        getVal: (q) => computeQittaFinancialSummary(q).collectedAmount,
        sumKey: 'paid',
      });
      cols.push({
        header: `المتبقي (${cur})`,
        type: 'currency',
        getVal: (q) => computeQittaFinancialSummary(q).remainingAmount,
        sumKey: 'rem',
      });
      cols.push({ header: 'الحالة', type: 'text', getVal: (q) => normalizeQittaStatus(q.status) });
    }
    if (cols.length === 0) cols.push({ header: 'اسم القطة', type: 'text', getVal: (q) => q.name });

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = data.filteredQittat.map((q) => cols.map((c) => c.getVal(q)));
    totalsRow = cols.map((c, idx) => {
      if (idx === 0) return 'الإجمالي (دون الملغاة)';
      if (c.sumKey === 'total') return addCurrency(...activeNonCancelled.map((q) => q.totalAmount));
      if (c.sumKey === 'paid') return data.totalQittatCollected;
      if (c.sumKey === 'rem') {
        return addCurrency(
          ...activeNonCancelled.map((q) => computeQittaFinancialSummary(q).remainingAmount)
        );
      }
      return '';
    });

    const qPayments = data.filteredQittaPayments ?? [];
    if (has(ids, 'qit_participants')) {
      extraSheets.push({
        sheetName: 'تفاصيل المشاركين',
        title: `${data.settings.fundName} | تفاصيل المشاركين في القطات`,
        headers: [
          'اسم القطة',
          'اسم المشارك',
          `نصيب المشارك (${cur})`,
          `المدفوع (${cur})`,
          `المتبقي (${cur})`,
          'الحالة',
          'تواريخ السداد',
        ],
        columnTypes: ['text', 'text', 'currency', 'currency', 'currency', 'text', 'text'],
        rows: data.filteredQittat.flatMap((q) =>
          q.participants.map((p) => {
            const dates = qPayments
              .filter((qp) => qp.qittaId === q.id && qp.memberId === p.memberId)
              .map((qp) => qp.paymentDate)
              .filter(Boolean);
            const dateLabel = dates.length > 0 ? Array.from(new Set(dates)).join('، ') : '—';
            return [
              normalizeQittaStatus(q.status) === 'ملغاة' ? `${q.name} (ملغاة)` : q.name,
              p.memberName,
              p.shareAmount,
              p.paidAmount,
              Math.max(0, subtractCurrency(p.shareAmount, p.paidAmount)),
              computeQittaParticipantStatus(p.paidAmount, p.shareAmount),
              dateLabel,
            ];
          })
        ),
      });
    }

    if (has(ids, 'qit_payments_log') && qPayments.length > 0) {
      extraSheets.push({
        sheetName: 'سجل دفعات القطات',
        title: `${data.settings.fundName} | سجل سندات دفعات القطات المستقل`,
        headers: ['رقم السند', 'القطة', 'المشارك', `المبلغ (${cur})`, `المتبقي بعد (${cur})`, 'تاريخ الدفع', 'المسجل'],
        columnTypes: ['text', 'text', 'text', 'currency', 'currency', 'date', 'text'],
        rows: qPayments.map((qp) => [
          qp.receiptNumber,
          qp.qittaNameSnapshot,
          qp.memberNameSnapshot,
          qp.amount,
          qp.remainingAfterSnapshot,
          qp.paymentDate,
          qp.recordedByName,
        ]),
        totalsRow: [
          'الإجمالي',
          `${qPayments.length} سند`,
          '',
          addCurrency(...qPayments.map((qp) => qp.amount)),
          '',
          '',
          '',
        ],
      });
    }
  } else if (data.reportType === 'marriage-aid') {
    const disbList = data.marriageAidDisbursements ?? [];
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (a: MarriageAid) => string | number;
      sumKey?: 'approved' | 'disbursed' | 'remaining';
    }[] = [];

    if (has(ids, 'ma_beneficiary')) {
      cols.push({ header: 'رقم الطلب', type: 'text', getVal: (a) => a.requestNumber || '—' });
      cols.push({
        header: 'اسم المستفيد',
        type: 'text',
        getVal: (a) => resolveAidMemberDetails(a, data.allMembers).memberName,
      });
    }
    if (has(ids, 'ma_national_id')) {
      cols.push({
        header: 'رقم الهوية',
        type: 'text',
        getVal: (a) => resolveAidMemberDetails(a, data.allMembers).nationalId,
      });
    }
    if (has(ids, 'ma_amount')) {
      cols.push({
        header: `المعتمد (${cur})`,
        type: 'currency',
        getVal: (a) => computeMarriageAidAmounts(a, disbList).approvedAmount,
        sumKey: 'approved',
      });
      cols.push({
        header: `المصروف فعلياً (${cur})`,
        type: 'currency',
        getVal: (a) => computeMarriageAidAmounts(a, disbList).disbursedAmount,
        sumKey: 'disbursed',
      });
      cols.push({
        header: `المتبقي (${cur})`,
        type: 'currency',
        getVal: (a) => computeMarriageAidAmounts(a, disbList).remainingAmount,
        sumKey: 'remaining',
      });
    }
    if (has(ids, 'ma_dates')) {
      cols.push({ header: 'تاريخ التسجيل / الطلب', type: 'date', getVal: (a) => a.dueDate });
      cols.push({ header: 'تاريخ الاعتماد', type: 'date', getVal: (a) => a.approvalDate || '—' });
      cols.push({
        header: 'تاريخ آخر صرف',
        type: 'date',
        getVal: (a) =>
          a.lastDisbursementDate && a.lastDisbursementDate !== '—'
            ? a.lastDisbursementDate
            : a.disbursementDate && a.disbursementDate !== '—'
              ? a.disbursementDate
              : '—',
      });
    }
    if (has(ids, 'ma_status')) {
      cols.push({
        header: 'الأهلية',
        type: 'text',
        getVal: (a) => computeMarriageAidAmounts(a, disbList).eligibilityStatus,
      });
      cols.push({
        header: 'حالة الصرف',
        type: 'text',
        getVal: (a) => computeMarriageAidAmounts(a, disbList).canonicalStatus,
      });
      cols.push({ header: 'ملاحظات', type: 'text', getVal: (a) => a.notes || '—' });
    }
    if (cols.length === 0) {
      cols.push({
        header: 'اسم المستفيد',
        type: 'text',
        getVal: (a) => resolveAidMemberDetails(a, data.allMembers).memberName,
      });
    }

    const activeOrCompleted = data.filteredMarriageAids.filter((a) => {
      const st = computeMarriageAidAmounts(a, disbList).canonicalStatus;
      return st !== 'مرفوضة' && st !== 'ملغاة';
    });

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = data.filteredMarriageAids.map((a) => cols.map((c) => c.getVal(a)));
    totalsRow = cols.map((c, idx) => {
      if (idx === 0) return 'الإجمالي';
      if (c.sumKey === 'approved') {
        return addCurrency(...activeOrCompleted.map((a) => computeMarriageAidAmounts(a, disbList).approvedAmount));
      }
      if (c.sumKey === 'disbursed') {
        return addCurrency(...data.filteredMarriageAids.map((a) => computeMarriageAidAmounts(a, disbList).disbursedAmount));
      }
      if (c.sumKey === 'remaining') {
        return addCurrency(...activeOrCompleted.map((a) => computeMarriageAidAmounts(a, disbList).remainingAmount));
      }
      return '';
    });

    if (has(ids, 'ma_disbursements_log')) {
      const filteredAidIds = new Set(data.filteredMarriageAids.map((a) => a.id));
      const matchedDisb = disbList.filter(
        (d) => filteredAidIds.has(d.aidId) && d.entryType === 'disbursement'
      );
      if (matchedDisb.length > 0) {
        extraSheets.push({
          sheetName: 'سجل سندات الصرف',
          title: `${data.settings.fundName} | سجل سندات صرف معونة الزواج`,
          headers: ['رقم السند', 'رقم الطلب', 'المستفيد', `المبلغ (${cur})`, 'تاريخ الصرف', 'طريقة الصرف', 'الحالة'],
          columnTypes: ['text', 'text', 'text', 'currency', 'date', 'text', 'text'],
          rows: matchedDisb.map((d) => [
            d.voucherNumber,
            d.requestNumber || '—',
            d.memberNameSnapshot,
            d.amount,
            d.disbursementDate,
            d.paymentMethod,
            d.isReversed ? 'معكوس' : 'مصروف فعلياً',
          ]),
        });
      }
    }
  } else if (data.reportType === 'cash-transactions') {
    const ledgerRows = data.filteredCashTransactions ?? [];
    const cols: {
      header: string;
      type: ExcelColumnType;
      getVal: (tx: CashTransaction) => string | number;
      sumSigned?: boolean;
    }[] = [];

    if (has(ids, 'cash_date')) cols.push({ header: 'التاريخ', type: 'date', getVal: (tx) => tx.date });
    if (has(ids, 'cash_direction')) {
      cols.push({
        header: 'نوع الحركة',
        type: 'text',
        getVal: (tx) => (tx.direction === 'income' ? 'داخل (إيراد)' : 'خارج (مصروف)'),
      });
    }
    if (has(ids, 'cash_category')) {
      cols.push({
        header: 'التصنيف',
        type: 'text',
        getVal: (tx) => CASH_CATEGORY_LABELS[tx.category] ?? tx.category,
      });
    }
    if (has(ids, 'cash_desc')) {
      cols.push({ header: 'البيان / الوصف', type: 'text', getVal: (tx) => tx.description || '—' });
      cols.push({ header: 'المرجع', type: 'text', getVal: (tx) => tx.sourceRef || tx.sourceId || '—' });
    }
    if (has(ids, 'cash_member')) {
      cols.push({ header: 'العضو', type: 'text', getVal: (tx) => tx.memberName || '—' });
      cols.push({ header: 'المجموعة', type: 'text', getVal: (tx) => tx.groupName || '—' });
    }
    if (has(ids, 'cash_amount')) {
      cols.push({
        header: `المبلغ (${cur})`,
        type: 'currency',
        getVal: (tx) => (tx.direction === 'income' ? tx.amount : -tx.amount),
        sumSigned: true,
      });
    }
    if (has(ids, 'cash_running')) {
      cols.push({
        header: `الرصيد الجاري (${cur})`,
        type: 'currency',
        getVal: (tx) => fromHalalas(tx.runningBalanceHalalas ?? 0),
      });
    }
    if (has(ids, 'cash_recorded_by')) {
      cols.push({ header: 'مسجل بواسطة', type: 'text', getVal: (tx) => tx.recordedBy || '—' });
      cols.push({ header: 'الملاحظات', type: 'text', getVal: (tx) => tx.notes || '—' });
    }

    if (cols.length === 0) {
      cols.push({ header: 'البيان', type: 'text', getVal: (tx) => tx.description || tx.id });
    }

    const netFilteredH = ledgerRows.reduce((acc, tx) => {
      const h = tx.amountHalalas ?? toHalalas(tx.amount);
      return acc + (tx.direction === 'income' ? h : -h);
    }, 0);

    headers = cols.map((c) => c.header);
    columnTypes = cols.map((c) => c.type);
    rows = ledgerRows.map((tx) => cols.map((c) => c.getVal(tx)));
    totalsRow = cols.map((c, idx) => {
      if (idx === 0) return 'صافي الحركات المصفاة';
      if (c.sumSigned) return fromHalalas(netFilteredH);
      return '';
    });

    // Inject authoritative Cash Ledger KPIs into summaryRows
    summaryRows.splice(
      0,
      summaryRows.length,
      { label: `الرصيد الافتتاحي الموثق (${cur})`, value: data.openingBalance ?? 0 },
      { label: `إجمالي الإيرادات الفعلية (${cur})`, value: data.totalActualIncome ?? data.totalCollectedPayments },
      { label: `إجمالي المصروفات الفعلية (${cur})`, value: data.totalActualExpense ?? 0 },
      { label: `الرصيد النقدي الحالي للصندوق (${cur})`, value: data.netFundBalance }
    );
    if (data.selectedYear !== 'all' && data.selectedYearNetFlow !== undefined) {
      summaryRows.push({
        label: `صافي حركة السنة ${data.selectedYear} (${cur})`,
        value: data.selectedYearNetFlow,
      });
    }
  } else if (data.reportType === 'member-statement' && data.statementMember && data.statementData) {
    const stmt = data.statementData;
    const mem = data.statementMember;
    const memMeta: string[] = [...metaLines];
    if (has(ids, 'stmt_member_info')) {
      memMeta.push(
        `العضو: ${mem.name}${has(ids, 'stmt_national_id') ? ` | الهوية: ${mem.nationalId}` : ''} | الميلاد: ${mem.birthDate} | الانضمام: ${mem.joinDate}`
      );
    }
    if (has(ids, 'stmt_group')) {
      memMeta.push(`المجموعة: ${mem.groupName}`);
    }
    metaLines.splice(0, metaLines.length, ...memMeta);

    headers = ['النوع', 'البيان / السنة', 'التاريخ', `المطلوب (${cur})`, `المدفوع (${cur})`, `المتبقي (${cur})`, 'الحالة'];
    columnTypes = ['text', 'text', 'date', 'currency', 'currency', 'currency', 'text'];

    if (has(ids, 'stmt_subs_annual') || has(ids, 'stmt_previous_years')) {
      stmt.memSubs.forEach((s) => {
        rows.push([
          'اشتراك سنوي',
          `سنة ${s.cfg.year} (تأسيس + ${s.cfg.monthsCount} شهراً)`,
          '—',
          s.totals.totalDue,
          s.totals.totalPaid,
          s.totals.remaining,
          s.totals.remaining === 0 ? 'مسدد' : 'متبقي',
        ]);
      });
    }
    if (has(ids, 'stmt_payments')) {
      stmt.memPayments.forEach((p) => {
        rows.push([
          'سند سداد',
          `${p.receiptNumber ? `${p.receiptNumber} — ` : ''}${formatPaymentAllocations(p, cur)} (${p.paymentMethod} - ${p.year})`,
          p.date,
          p.dueAmount,
          p.amount,
          p.remainingAmount,
          p.status,
        ]);
      });
    }
    if (!data.isGroupLeader && has(ids, 'stmt_qittat')) {
      stmt.memQittat.forEach(({ qitta, participant }) => {
        rows.push([
          'قطة تشاركية (مستقلة)',
          normalizeQittaStatus(qitta.status) === 'ملغاة' ? `${qitta.name} (ملغاة)` : qitta.name,
          qitta.billDate || qitta.createdAt,
          participant.shareAmount,
          participant.paidAmount,
          Math.max(0, subtractCurrency(participant.shareAmount, participant.paidAmount)),
          computeQittaParticipantStatus(participant.paidAmount, participant.shareAmount),
        ]);
      });
    }
    if (!data.isGroupLeader && has(ids, 'stmt_marriage')) {
      const disbList = data.marriageAidDisbursements ?? [];
      stmt.memMarriageAids.forEach((a) => {
        const computed = computeMarriageAidAmounts(a, disbList);
        rows.push([
          'معونة زواج',
          `${a.requestNumber ? `${a.requestNumber} — ` : ''}${a.notes || computed.eligibilityStatus}`,
          a.lastDisbursementDate && a.lastDisbursementDate !== '—'
            ? a.lastDisbursementDate
            : a.disbursementDate && a.disbursementDate !== '—'
              ? a.disbursementDate
              : a.dueDate,
          computed.approvedAmount,
          computed.disbursedAmount,
          computed.remainingAmount,
          computed.canonicalStatus,
        ]);
      });
    }

    totalsRow = [
      'الملخص الإجمالي للاشتراكات',
      '',
      '',
      stmt.totalDue,
      stmt.totalPaid,
      stmt.totalRemaining,
      '',
    ];

    if (has(ids, 'stmt_months_12') && stmt.memSubs.length > 0) {
      extraSheets.push({
        sheetName: 'تفصيل الأشهر الاثني عشر',
        title: `${data.settings.fundName} | تفصيل الأشهر للعضو ${mem.name}`,
        headers: ['السنة', 'التأسيس المدفوع', ...ARABIC_MONTHS],
        columnTypes: ['integer', 'currency', ...ARABIC_MONTHS.map((): ExcelColumnType => 'currency')],
        rows: stmt.memSubs.map((s) => [
          s.cfg.year,
          s.totals.foundingPaid,
          ...ARABIC_MONTHS.map((_, i) => s.totals.monthPaidAmounts[i] ?? 0),
        ]),
      });
    }
  }

  const hasPii = ids.some((id) => PII_FIELD_IDS.has(id));

  return {
    filename: `تقرير-${data.reportType}-${yearLabel}`,
    sheetName: data.activeReportLabel,
    title: `${data.settings.fundName} – ${data.settings.subName} | ${data.activeReportLabel}`,
    metaLines,
    summaryRows,
    headers,
    rows,
    totalsRow,
    columnTypes,
    extraSheets: extraSheets.length > 0 ? extraSheets : undefined,
    recordCount: rows.length,
    hasPii,
  };
}

// ==================== AUDIT LOG ENTRY BUILDER (NO FILE CONTENT, NO PII) ====================

export function buildReportExportAuditEntry(params: {
  actor: SystemUser;
  reportType: ReportType;
  format: 'pdf' | 'excel';
  selectedYear: number | 'all';
  groupId: string;
  selectedFieldIds: string[];
  recordCount: number;
  filename: string;
}): Omit<AuditLog, 'id' | 'timestamp'> {
  const actorUid = (params.actor as { uid?: string }).uid || params.actor.id;
  const safeFields = params.selectedFieldIds.filter((f) => !PII_FIELD_IDS.has(f));
  const includedPiiOptIn = params.selectedFieldIds.some((f) => PII_FIELD_IDS.has(f));

  return {
    action: 'report_exported',
    performedByUid: actorUid,
    performedByName: params.actor.name,
    performedByRole: params.actor.role,
    targetEntityType: 'reports',
    targetEntityId: params.reportType,
    details: {
      reportType: params.reportType,
      format: params.format,
      year: String(params.selectedYear),
      groupId: params.groupId,
      filename: params.filename,
      fieldsCount: params.selectedFieldIds.length,
      nonPiiFields: safeFields,
      includedPiiOptIn,
      recordCount: params.recordCount,
    },
  };
}
