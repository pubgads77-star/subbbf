import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import html2canvas from 'html2canvas-pro';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { shapeArabicForPdf, wrapArabicTextLines } from './arabicPdfShaper';

export type ExcelColumnType = 'text' | 'currency' | 'integer' | 'date';

export interface ExcelSummaryRow {
  label: string;
  value: string | number;
}

export interface ReportExcelSheet {
  sheetName: string;
  title: string;
  metaLines?: string[];
  summaryRows?: ExcelSummaryRow[];
  headers: string[];
  rows: (string | number)[][];
  totalsRow?: (string | number)[];
  columnTypes?: ExcelColumnType[];
}

export interface GeneratedExportFile {
  blob: Blob;
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  pageCount?: number;
}

export interface VectorPdfExportOptions {
  filename: string;
  title: string;
  subtitle: string;
  dateLabel?: string;
  metaLines: string[];
  summaryRows: ExcelSummaryRow[];
  headers: string[];
  rows: (string | number)[][];
  totalsRow?: (string | number)[];
  extraSheets?: ReportExcelSheet[];
  currency?: string;
  issuerName?: string;
  orientation?: 'portrait' | 'landscape' | 'auto';
  pageSize?: 'a4' | 'a3' | 'letter';
  fonts?: {
    regularBase64: string;
    boldBase64: string;
  };
}

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDateToUtcDate(iso: string): Date | null {
  if (!ISO_DATE_ONLY_RE.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return null;
  const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function inferColumnTypes(spec: ReportExcelSheet): ExcelColumnType[] {
  if (spec.columnTypes && spec.columnTypes.length === spec.headers.length) {
    return spec.columnTypes;
  }
  return spec.headers.map((header, colIdx) => {
    const h = String(header || '');
    if (h.includes('تاريخ') || h.includes('التاريخ')) {
      return 'date';
    }
    if (
      h.includes('السنة') ||
      h.includes('عدد') ||
      h.includes('المسددون') ||
      h.includes('متأخر')
    ) {
      // Check if sample row has numbers
      const sample = spec.rows.find((r) => r[colIdx] !== '' && r[colIdx] !== undefined);
      if (sample && typeof sample[colIdx] === 'number' && Number.isInteger(sample[colIdx])) {
        return 'integer';
      }
    }
    if (
      h.includes('المبلغ') ||
      h.includes('ر.س') ||
      h.includes('المطلوب') ||
      h.includes('المدفوع') ||
      h.includes('المتبقي') ||
      h.includes('الرصيد') ||
      h.includes('القيمة') ||
      h.includes('التأسيس') ||
      h.includes('الشهري') ||
      h.includes('المعتمد') ||
      h.includes('المصروف') ||
      h.includes('المحصل') ||
      h.includes('الداخل') ||
      h.includes('الخارج') ||
      h.includes('الصافي') ||
      h.includes('النصيب')
    ) {
      return 'currency';
    }
    return 'text';
  });
}

interface BuiltWorksheetMeta {
  ws: XLSX.WorkSheet;
  freezeRows: number;
}

function buildWorksheetFromSheetSpec(spec: ReportExcelSheet): BuiltWorksheetMeta {
  const colTypes = inferColumnTypes(spec);
  const aoa: (string | number | Date)[][] = [
    [spec.title],
    ...(spec.metaLines ?? []).map((line) => [line]),
  ];

  if (spec.metaLines && spec.metaLines.length > 0) {
    aoa.push([]);
  }

  if (spec.summaryRows && spec.summaryRows.length > 0) {
    aoa.push(['ملخص المؤشرات', 'القيمة']);
    spec.summaryRows.forEach((s) => aoa.push([s.label, s.value]));
    aoa.push([]);
  }

  const headerRowIdx0 = aoa.length; // 0-indexed row of table header
  aoa.push(spec.headers);

  const dataStartRowIdx0 = aoa.length;
  spec.rows.forEach((row) => {
    const typedRow: (string | number | Date)[] = row.map((val, colIdx) => {
      if (colTypes[colIdx] === 'date' && typeof val === 'string') {
        const dt = parseIsoDateToUtcDate(val.trim());
        if (dt) return dt;
      }
      return val;
    });
    aoa.push(typedRow);
  });

  const dataEndRowIdx0 = Math.max(headerRowIdx0, aoa.length - 1);

  if (spec.totalsRow && spec.totalsRow.length > 0) {
    aoa.push(spec.totalsRow);
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true });
  ws['!views'] = [{ rightToLeft: true }];

  // Apply real Excel number formats & date formats
  for (let r = 0; r < aoa.length; r++) {
    for (let c = 0; c < Math.max(2, spec.headers.length); c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = ws[addr];
      if (!cell) continue;
      if (cell.t === 'd') {
        cell.z = 'yyyy-mm-dd';
      } else if (cell.t === 'n') {
        if (r >= dataStartRowIdx0) {
          cell.z = colTypes[c] === 'integer' ? '#,##0' : '#,##0.00';
        } else {
          // Summary rows: integers vs currency
          const label = String(aoa[r]?.[0] ?? '');
          cell.z =
            label.includes('عدد') && Number.isInteger(cell.v)
              ? '#,##0'
              : '#,##0.00';
        }
      }
    }
  }

  // Enable Excel AutoFilter over the table header + data rows
  if (spec.headers.length > 0 && spec.rows.length > 0) {
    const startRef = XLSX.utils.encode_cell({ r: headerRowIdx0, c: 0 });
    const endRef = XLSX.utils.encode_cell({
      r: dataEndRowIdx0,
      c: spec.headers.length - 1,
    });
    ws['!autofilter'] = { ref: `${startRef}:${endRef}` };
  }

  const allTableRows = [
    spec.headers,
    ...spec.rows,
    ...(spec.totalsRow ? [spec.totalsRow] : []),
  ];
  const colCount = Math.max(2, ...allTableRows.map((r) => r.length));

  ws['!cols'] = Array.from({ length: colCount }, (_, colIdx) => {
    const maxLen = allTableRows.reduce(
      (max, row) => Math.max(max, String(row[colIdx] ?? '').length),
      0
    );
    const summaryLen =
      colIdx < 2 && spec.summaryRows
        ? spec.summaryRows.reduce(
            (max, s) =>
              Math.max(max, String(colIdx === 0 ? s.label : s.value).length),
            0
          )
        : 0;
    const width = Math.min(54, Math.max(14, Math.max(maxLen, summaryLen) + 6));
    return { wch: width };
  });

  return {
    ws,
    freezeRows: headerRowIdx0 + 1, // 1-indexed row count to freeze (keeps table header pinned)
  };
}

/**
 * Post-processes SheetJS Community XLSX zip XML using fflate so every worksheet
 * genuinely enables RTL (`rightToLeft="1"`) and Freeze Panes (`<pane state="frozen" .../>`)
 * in Microsoft Excel and LibreOffice Calc.
 */
function enhanceWorkbookXmlWithRtlAndFreezePanes(
  rawBytes: Uint8Array,
  freezeRowsPerSheet: number[]
): Uint8Array {
  try {
    const archive = unzipSync(rawBytes);
    const sheetPaths = Object.keys(archive)
      .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
      .sort((a, b) => {
        const na = Number(a.match(/sheet(\d+)\.xml/)?.[1] ?? 0);
        const nb = Number(b.match(/sheet(\d+)\.xml/)?.[1] ?? 0);
        return na - nb;
      });

    sheetPaths.forEach((path, idx) => {
      const xml = strFromU8(archive[path]);
      const freezeRows = freezeRowsPerSheet[idx] ?? 1;
      const topLeftCell = `A${freezeRows + 1}`;
      const paneXml =
        freezeRows > 0
          ? `<pane ySplit="${freezeRows}" topLeftCell="${topLeftCell}" activePane="bottomLeft" state="frozen"/>`
          : '';

      // Replace <sheetView .../> or <sheetViews>...</sheetViews> cleanly
      const nextSheetView = `<sheetViews><sheetView rightToLeft="1" workbookViewId="0">${paneXml}</sheetView></sheetViews>`;
      let updatedXml = xml;
      if (/<sheetViews>[\s\S]*?<\/sheetViews>/.test(xml)) {
        updatedXml = xml.replace(/<sheetViews>[\s\S]*?<\/sheetViews>/, nextSheetView);
      } else if (/<worksheet[^>]*>/.test(xml)) {
        updatedXml = xml.replace(/(<worksheet[^>]*>)/, `$1${nextSheetView}`);
      }
      archive[path] = strToU8(updatedXml);
    });

    return zipSync(archive);
  } catch {
    return rawBytes;
  }
}

export function buildReportWorkbook(options: {
  sheetName: string;
  title: string;
  metaLines: string[];
  summaryRows: ExcelSummaryRow[];
  headers: string[];
  rows: (string | number)[][];
  totalsRow?: (string | number)[];
  columnTypes?: ExcelColumnType[];
  extraSheets?: ReportExcelSheet[];
}): { wb: XLSX.WorkBook; freezeRowsPerSheet: number[] } {
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };

  const usedNames = new Set<string>();
  const freezeRowsPerSheet: number[] = [];

  const registerSheet = (spec: ReportExcelSheet) => {
    const baseName =
      spec.sheetName.replace(/[\\/?*[\]:]/g, '').trim().slice(0, 28) || 'التقرير';
    let candidate = baseName;
    let counter = 2;
    while (usedNames.has(candidate)) {
      candidate = `${baseName.slice(0, 25)} (${counter})`;
      counter++;
    }
    usedNames.add(candidate);
    const built = buildWorksheetFromSheetSpec(spec);
    freezeRowsPerSheet.push(built.freezeRows);
    XLSX.utils.book_append_sheet(wb, built.ws, candidate);
  };

  registerSheet({
    sheetName: options.sheetName,
    title: options.title,
    metaLines: options.metaLines,
    summaryRows: options.summaryRows,
    headers: options.headers,
    rows: options.rows,
    totalsRow: options.totalsRow,
    columnTypes: options.columnTypes,
  });

  if (options.extraSheets) {
    options.extraSheets.forEach(registerSheet);
  }

  return { wb, freezeRowsPerSheet };
}

export function buildReportWorkbookBytes(options: {
  sheetName: string;
  title: string;
  metaLines: string[];
  summaryRows: ExcelSummaryRow[];
  headers: string[];
  rows: (string | number)[][];
  totalsRow?: (string | number)[];
  columnTypes?: ExcelColumnType[];
  extraSheets?: ReportExcelSheet[];
}): Uint8Array {
  const { wb, freezeRowsPerSheet } = buildReportWorkbook(options);
  const rawBuffer = XLSX.write(wb, {
    bookType: 'xlsx',
    type: 'array',
    cellDates: true,
  }) as ArrayBuffer;
  return enhanceWorkbookXmlWithRtlAndFreezePanes(
    new Uint8Array(rawBuffer),
    freezeRowsPerSheet
  );
}

// ==================== PLATFORM SAVE & SHARE (WEB / CAPACITOR / MOBILE) ====================

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function isCapacitorNativeRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } })
    .Capacitor;
  return Boolean(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function saveExportedFileToDevice(
  file: GeneratedExportFile
): Promise<{ method: 'web' | 'capacitor' }> {
  if (typeof window !== 'undefined' && isCapacitorNativeRuntime()) {
    const capPlugins = (
      window as unknown as {
        Capacitor?: {
          Plugins?: {
            Filesystem?: {
              writeFile: (opts: {
                path: string;
                data: string;
                directory: string;
                recursive?: boolean;
              }) => Promise<{ uri: string }>;
            };
          };
        };
      }
    ).Capacitor?.Plugins;

    if (capPlugins?.Filesystem?.writeFile) {
      const base64Data = uint8ArrayToBase64(file.bytes);
      await capPlugins.Filesystem.writeFile({
        path: file.filename,
        data: base64Data,
        directory: 'DOCUMENTS',
        recursive: true,
      });
      return { method: 'capacitor' };
    }
  }

  triggerBlobDownload(file.blob, file.filename);
  return { method: 'web' };
}

export async function shareExportedFile(
  file: GeneratedExportFile,
  title: string,
  text: string
): Promise<string | null> {
  // 1. Capacitor Native Share Plugin (Android / iOS native shell)
  if (typeof window !== 'undefined' && isCapacitorNativeRuntime()) {
    const capPlugins = (
      window as unknown as {
        Capacitor?: {
          Plugins?: {
            Filesystem?: {
              writeFile: (opts: {
                path: string;
                data: string;
                directory: string;
                recursive?: boolean;
              }) => Promise<{ uri: string }>;
            };
            Share?: {
              share: (opts: {
                title: string;
                text?: string;
                url: string;
                dialogTitle?: string;
              }) => Promise<void>;
            };
          };
        };
      }
    ).Capacitor?.Plugins;

    if (capPlugins?.Filesystem?.writeFile && capPlugins?.Share?.share) {
      try {
        const base64Data = uint8ArrayToBase64(file.bytes);
        const written = await capPlugins.Filesystem.writeFile({
          path: file.filename,
          data: base64Data,
          directory: 'CACHE',
          recursive: true,
        });
        await capPlugins.Share.share({
          title,
          text,
          url: written.uri,
          dialogTitle: title,
        });
        return null;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return null;
      }
    }
  }

  // 2. Web Share API Level 2 (iOS Safari, Android Chrome, Mobile WebViews)
  try {
    const fileObj = new File([file.blob], file.filename, {
      type: file.mimeType,
    });
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [fileObj] })
    ) {
      await navigator.share({
        title,
        text,
        files: [fileObj],
      });
      return null;
    }
    return 'المشاركة المباشرة للملفات غير مدعومة في هذا المتصفح، يمكنك استخدام زر «حفظ / تنزيل الملف» ومشاركته من جهازك.';
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') return null;
    return 'تعذرت المشاركة المباشرة، يمكنك حفظ الملف ومشاركته يدوياً.';
  }
}

export function downloadReportExcel(options: {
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
}): GeneratedExportFile {
  const bytes = buildReportWorkbookBytes(options);
  const mimeType =
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const copyBuffer = new Uint8Array(bytes).buffer;
  const blob = new Blob([copyBuffer], { type: mimeType });
  const finalFilename = options.filename.endsWith('.xlsx')
    ? options.filename
    : `${options.filename}.xlsx`;

  triggerBlobDownload(blob, finalFilename);

  return {
    blob,
    bytes,
    filename: finalFilename,
    mimeType,
  };
}

// ==================== SEARCHABLE VECTOR ARABIC PDF ENGINE ====================

let cachedArabicFontsPromise: Promise<{
  regularBase64: string;
  boldBase64: string;
}> | null = null;

async function arrayBufferToBase64(buffer: ArrayBuffer): Promise<string> {
  return uint8ArrayToBase64(new Uint8Array(buffer));
}

async function loadNotoArabicFonts(): Promise<{
  regularBase64: string;
  boldBase64: string;
}> {
  if (!cachedArabicFontsPromise) {
    cachedArabicFontsPromise = (async () => {
      if (typeof window !== 'undefined' && typeof fetch === 'function') {
        const [regRes, boldRes] = await Promise.all([
          fetch('/fonts/NotoNaskhArabic-Regular.ttf'),
          fetch('/fonts/NotoNaskhArabic-Bold.ttf'),
        ]);
        if (!regRes.ok || !boldRes.ok) {
          throw new Error('تعذر تحميل الخط العربي لتوليد ملف PDF');
        }
        const [regBuf, boldBuf] = await Promise.all([
          regRes.arrayBuffer(),
          boldRes.arrayBuffer(),
        ]);
        return {
          regularBase64: await arrayBufferToBase64(regBuf),
          boldBase64: await arrayBufferToBase64(boldBuf),
        };
      }
      throw new Error('الخط العربي غير متاح في هذه البيئة');
    })();
  }
  return cachedArabicFontsPromise;
}

function formatPdfCellText(val: string | number): string {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '0';
    return val.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
  const str = String(val ?? '').trim();
  return str || '—';
}

export function buildVectorArabicReportPdfBytes(
  options: VectorPdfExportOptions & {
    fonts: { regularBase64: string; boldBase64: string };
  }
): { bytes: Uint8Array; pageCount: number; orientation: 'portrait' | 'landscape' } {
  const orientation: 'portrait' | 'landscape' =
    options.orientation === 'portrait' || options.orientation === 'landscape'
      ? options.orientation
      : options.headers.length >= 7
        ? 'landscape'
        : 'portrait';

  const pageSize = options.pageSize || 'a4';
  const pdf = new jsPDF({
    orientation,
    unit: 'mm',
    format: pageSize,
    compress: true,
  });

  pdf.addFileToVFS('NotoNaskhArabic-Regular.ttf', options.fonts.regularBase64);
  pdf.addFont('NotoNaskhArabic-Regular.ttf', 'NotoNaskhArabic', 'normal');
  pdf.addFileToVFS('NotoNaskhArabic-Bold.ttf', options.fonts.boldBase64);
  pdf.addFont('NotoNaskhArabic-Bold.ttf', 'NotoNaskhArabic', 'bold');
  pdf.setFont('NotoNaskhArabic', 'normal');

  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const marginX = 12;
  const headerBottomY = 23;
  const footerTopY = pageHeight - 12;
  const contentWidth = pageWidth - marginX * 2;
  const rightEdgeX = pageWidth - marginX;
  const dateLabel = options.dateLabel || new Date().toLocaleDateString('ar-SA');
  const currency = options.currency || 'ر.س';

  const drawPageChrome = (isContinuation: boolean) => {
    // Top Brand Header Banner
    pdf.setFillColor(234, 243, 252); // #EAF3FC
    pdf.rect(0, 0, pageWidth, 21, 'F');
    pdf.setFillColor(18, 59, 112); // #123B70
    pdf.rect(0, 20.2, pageWidth, 0.8, 'F');

    // Shield emblem mark on top-right
    const logoX = rightEdgeX - 9;
    pdf.setFillColor(18, 59, 112);
    pdf.roundedRect(logoX, 4.5, 9, 11, 2, 2, 'F');
    pdf.setDrawColor(255, 255, 255);
    pdf.setLineWidth(0.45);
    pdf.line(logoX + 4.5, 7.2, logoX + 4.5, 13.2);
    pdf.line(logoX + 2.4, 9.8, logoX + 6.6, 9.8);

    // Title (Right-aligned)
    pdf.setFont('NotoNaskhArabic', 'bold');
    pdf.setFontSize(12);
    pdf.setTextColor(18, 59, 112);
    pdf.text(shapeArabicForPdf(options.title), rightEdgeX - 12, 9.5, {
      align: 'right',
    });

    // Subtitle
    pdf.setFont('NotoNaskhArabic', 'normal');
    pdf.setFontSize(9.5);
    pdf.setTextColor(40, 120, 200);
    const subText = isContinuation
      ? `${options.subtitle} (تابع)`
      : options.subtitle;
    pdf.text(shapeArabicForPdf(subText), rightEdgeX - 12, 16, {
      align: 'right',
    });

    // Issue Date (Left-aligned)
    pdf.setFontSize(8.5);
    pdf.setTextColor(74, 85, 104);
    pdf.text(shapeArabicForPdf(dateLabel), marginX, 12.5, { align: 'left' });
  };

  drawPageChrome(false);
  let cursorY = headerBottomY + 2;

  // Metadata Box
  if (options.metaLines.length > 0) {
    pdf.setFont('NotoNaskhArabic', 'normal');
    pdf.setFontSize(8);
    const wrappedMeta = options.metaLines.flatMap((line) =>
      wrapArabicTextLines(line, contentWidth - 8, (v) => pdf.getTextWidth(v))
    );
    const boxH = wrappedMeta.length * 4.2 + 4;
    pdf.setFillColor(248, 250, 252);
    pdf.setDrawColor(226, 232, 240);
    pdf.roundedRect(marginX, cursorY, contentWidth, boxH, 1.5, 1.5, 'FD');

    pdf.setTextColor(51, 65, 85);
    let my = cursorY + 4.2;
    for (const mLine of wrappedMeta) {
      pdf.text(mLine, rightEdgeX - 4, my, { align: 'right' });
      my += 4.2;
    }
    cursorY += boxH + 3.5;
  }

  // KPI Summary Cards
  if (options.summaryRows.length > 0) {
    const kpis = options.summaryRows.slice(0, 6);
    const colsPerRow = Math.min(kpis.length, 4);
    const gap = 2.5;
    const cardW = (contentWidth - gap * (colsPerRow - 1)) / colsPerRow;
    const cardH = 14.5;

    for (let i = 0; i < kpis.length; i += colsPerRow) {
      const chunk = kpis.slice(i, i + colsPerRow);
      if (cursorY + cardH > footerTopY - 6) {
        pdf.addPage();
        drawPageChrome(true);
        cursorY = headerBottomY + 2;
      }
      chunk.forEach((kpi, idx) => {
        // Place RTL: card 0 on rightmost position
        const x = rightEdgeX - (idx + 1) * cardW - idx * gap;
        pdf.setFillColor(248, 250, 252);
        pdf.setDrawColor(226, 232, 240);
        pdf.roundedRect(x, cursorY, cardW, cardH, 1.5, 1.5, 'FD');

        pdf.setFont('NotoNaskhArabic', 'normal');
        pdf.setFontSize(7.5);
        pdf.setTextColor(90, 104, 122);
        const labelLines = wrapArabicTextLines(kpi.label, cardW - 4, (v) =>
          pdf.getTextWidth(v)
        );
        pdf.text(labelLines[0] ?? '', x + cardW - 2.5, cursorY + 4.8, {
          align: 'right',
        });

        pdf.setFont('NotoNaskhArabic', 'bold');
        pdf.setFontSize(9.5);
        pdf.setTextColor(18, 59, 112);
        const valText =
          typeof kpi.value === 'number' && !kpi.label.includes('عدد')
            ? `${kpi.value.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${currency}`
            : String(kpi.value);
        pdf.text(shapeArabicForPdf(valText), x + cardW - 2.5, cursorY + 11.2, {
          align: 'right',
        });
      });
      cursorY += cardH + 3;
    }
  }

  // Helper to render any table with automatic RTL columns, row-safe pagination, and repeated headers
  const renderTableSection = (table: {
    sectionTitle?: string;
    headers: string[];
    rows: (string | number)[][];
    totalsRow?: (string | number)[];
    headerRgb?: [number, number, number];
  }) => {
    const colCount = Math.max(1, table.headers.length);
    const headerRgb = table.headerRgb ?? [18, 59, 112];

    if (table.sectionTitle) {
      if (cursorY + 16 > footerTopY) {
        pdf.addPage();
        drawPageChrome(true);
        cursorY = headerBottomY + 2;
      }
      pdf.setFont('NotoNaskhArabic', 'bold');
      pdf.setFontSize(10);
      pdf.setTextColor(18, 59, 112);
      pdf.text(shapeArabicForPdf(table.sectionTitle), rightEdgeX, cursorY + 4, {
        align: 'right',
      });
      cursorY += 7;
    }

    // Proportional column widths bounded safely inside contentWidth
    pdf.setFont('NotoNaskhArabic', 'normal');
    pdf.setFontSize(7.8);
    const rawWeights = table.headers.map((h, colIdx) => {
      const headerLen = String(h ?? '').length;
      const maxRowLen = table.rows
        .slice(0, 40)
        .reduce(
          (m, r) => Math.max(m, String(formatPdfCellText(r[colIdx] ?? '')).length),
          0
        );
      return Math.min(34, Math.max(9, Math.max(headerLen, maxRowLen)));
    });
    const weightSum = rawWeights.reduce((a, b) => a + b, 0) || 1;
    const colWidths = rawWeights.map((w) => (w / weightSum) * contentWidth);

    // Column X coordinates laid out RTL (col 0 is rightmost!)
    const colRightXs: number[] = [];
    let rx = rightEdgeX;
    for (let c = 0; c < colCount; c++) {
      colRightXs.push(rx);
      rx -= colWidths[c];
    }

    const drawHeaderRow = () => {
      pdf.setFont('NotoNaskhArabic', 'bold');
      pdf.setFontSize(7.8);
      const wrappedHeaders = table.headers.map((h, idx) =>
        wrapArabicTextLines(String(h), Math.max(8, colWidths[idx] - 3), (v) =>
          pdf.getTextWidth(v)
        )
      );
      const maxLines = Math.max(1, ...wrappedHeaders.map((w) => w.length));
      const rowH = maxLines * 3.8 + 4;

      if (cursorY + rowH > footerTopY) {
        pdf.addPage();
        drawPageChrome(true);
        cursorY = headerBottomY + 2;
      }

      pdf.setFillColor(headerRgb[0], headerRgb[1], headerRgb[2]);
      pdf.rect(marginX, cursorY, contentWidth, rowH, 'F');
      pdf.setTextColor(255, 255, 255);

      for (let c = 0; c < colCount; c++) {
        const lines = wrappedHeaders[c];
        lines.forEach((line, lIdx) => {
          pdf.text(
            line,
            colRightXs[c] - 1.5,
            cursorY + 4.2 + lIdx * 3.8,
            { align: 'right' }
          );
        });
      }
      cursorY += rowH;
    };

    drawHeaderRow();

    if (table.rows.length === 0) {
      const emptyH = 10;
      if (cursorY + emptyH > footerTopY) {
        pdf.addPage();
        drawPageChrome(true);
        cursorY = headerBottomY + 2;
        drawHeaderRow();
      }
      pdf.setFillColor(248, 250, 252);
      pdf.setDrawColor(226, 232, 240);
      pdf.rect(marginX, cursorY, contentWidth, emptyH, 'FD');
      pdf.setFont('NotoNaskhArabic', 'normal');
      pdf.setFontSize(8.5);
      pdf.setTextColor(90, 104, 122);
      pdf.text(
        shapeArabicForPdf('لا توجد سجلات مطابقة لمعايير التصفية المختارة.'),
        pageWidth / 2,
        cursorY + 6.2,
        { align: 'center' }
      );
      cursorY += emptyH + 4;
      return;
    }

    for (let rIdx = 0; rIdx < table.rows.length; rIdx++) {
      const row = table.rows[rIdx];
      pdf.setFont('NotoNaskhArabic', 'normal');
      pdf.setFontSize(7.5);
      const cellLines = Array.from({ length: colCount }, (_, c) =>
        wrapArabicTextLines(
          formatPdfCellText(row[c] ?? ''),
          Math.max(8, colWidths[c] - 2.6),
          (v) => pdf.getTextWidth(v)
        )
      );
      const maxLines = Math.max(1, ...cellLines.map((l) => l.length));
      const rowH = maxLines * 3.6 + 3.4;

      // Never split a row across page boundaries; repeat table header cleanly on new page
      if (cursorY + rowH > footerTopY) {
        pdf.addPage();
        drawPageChrome(true);
        cursorY = headerBottomY + 2;
        drawHeaderRow();
        pdf.setFont('NotoNaskhArabic', 'normal');
        pdf.setFontSize(7.5);
      }

      if (rIdx % 2 === 1) {
        pdf.setFillColor(248, 250, 252);
        pdf.rect(marginX, cursorY, contentWidth, rowH, 'F');
      }
      pdf.setDrawColor(226, 232, 240);
      pdf.line(marginX, cursorY + rowH, rightEdgeX, cursorY + rowH);

      pdf.setTextColor(23, 43, 69);
      for (let c = 0; c < colCount; c++) {
        cellLines[c].forEach((line, lIdx) => {
          pdf.text(
            line,
            colRightXs[c] - 1.3,
            cursorY + 3.8 + lIdx * 3.6,
            { align: 'right' }
          );
        });
      }
      cursorY += rowH;
    }

    if (table.totalsRow && table.totalsRow.length > 0) {
      pdf.setFont('NotoNaskhArabic', 'bold');
      pdf.setFontSize(7.8);
      const totalLines = Array.from({ length: colCount }, (_, c) =>
        wrapArabicTextLines(
          table.totalsRow?.[c] !== '' && table.totalsRow?.[c] !== undefined
            ? formatPdfCellText(table.totalsRow[c])
            : '',
          Math.max(8, colWidths[c] - 2.6),
          (v) => pdf.getTextWidth(v)
        )
      );
      const maxLines = Math.max(1, ...totalLines.map((l) => l.length));
      const rowH = maxLines * 3.8 + 4;

      if (cursorY + rowH > footerTopY) {
        pdf.addPage();
        drawPageChrome(true);
        cursorY = headerBottomY + 2;
      }

      pdf.setFillColor(234, 243, 252);
      pdf.rect(marginX, cursorY, contentWidth, rowH, 'F');
      pdf.setDrawColor(18, 59, 112);
      pdf.line(marginX, cursorY, rightEdgeX, cursorY);
      pdf.setTextColor(18, 59, 112);

      for (let c = 0; c < colCount; c++) {
        totalLines[c].forEach((line, lIdx) => {
          if (!line) return;
          pdf.text(
            line,
            colRightXs[c] - 1.3,
            cursorY + 4.1 + lIdx * 3.8,
            { align: 'right' }
          );
        });
      }
      cursorY += rowH;
    }

    cursorY += 5;
  };

  renderTableSection({
    headers: options.headers,
    rows: options.rows,
    totalsRow: options.totalsRow,
    headerRgb: [18, 59, 112],
  });

  if (options.extraSheets) {
    for (const sheet of options.extraSheets) {
      renderTableSection({
        sectionTitle: sheet.sheetName,
        headers: sheet.headers,
        rows: sheet.rows,
        totalsRow: sheet.totalsRow,
        headerRgb: [40, 120, 200],
      });
    }
  }

  // Signature Footer
  if (cursorY + 10 > footerTopY) {
    pdf.addPage();
    drawPageChrome(true);
    cursorY = headerBottomY + 4;
  }
  pdf.setDrawColor(203, 213, 225);
  pdf.line(marginX, cursorY, rightEdgeX, cursorY);
  pdf.setFont('NotoNaskhArabic', 'normal');
  pdf.setFontSize(8);
  pdf.setTextColor(90, 104, 122);
  pdf.text(
    shapeArabicForPdf(`وثيقة صادرة إلكترونياً من نظام ${options.title}`),
    rightEdgeX,
    cursorY + 5,
    { align: 'right' }
  );
  if (options.issuerName) {
    pdf.setFont('NotoNaskhArabic', 'bold');
    pdf.setTextColor(23, 43, 69);
    pdf.text(
      shapeArabicForPdf(`المُصدر: ${options.issuerName}`),
      marginX,
      cursorY + 5,
      { align: 'left' }
    );
  }

  // Stamp exact page numbers ("صفحة X من Y") across all pages
  const totalPages = pdf.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    pdf.setPage(p);
    pdf.setDrawColor(203, 213, 225);
    pdf.line(marginX, pageHeight - 10, rightEdgeX, pageHeight - 10);
    pdf.setFont('NotoNaskhArabic', 'normal');
    pdf.setFontSize(8);
    pdf.setTextColor(74, 85, 104);
    pdf.text(
      shapeArabicForPdf('صندوق الإشراف – ذوي محسن'),
      rightEdgeX,
      pageHeight - 5.5,
      { align: 'right' }
    );
    pdf.text(
      shapeArabicForPdf(`صفحة ${p} من ${totalPages}`),
      marginX,
      pageHeight - 5.5,
      { align: 'left' }
    );
  }

  const ab = pdf.output('arraybuffer') as ArrayBuffer;
  return {
    bytes: new Uint8Array(ab),
    pageCount: totalPages,
    orientation,
  };
}

export async function downloadVectorArabicReportPdf(
  options: VectorPdfExportOptions
): Promise<GeneratedExportFile> {
  const fonts = options.fonts ?? (await loadNotoArabicFonts());
  const built = buildVectorArabicReportPdfBytes({ ...options, fonts });
  const finalFilename = options.filename.endsWith('.pdf')
    ? options.filename
    : `${options.filename}.pdf`;
  const mimeType = 'application/pdf';
  const blob = new Blob([new Uint8Array(built.bytes).buffer], { type: mimeType });
  triggerBlobDownload(blob, finalFilename);
  return {
    blob,
    bytes: built.bytes,
    filename: finalFilename,
    mimeType,
    pageCount: built.pageCount,
  };
}

/** Renders crisp RTL Arabic header/footer text as PNG using browser Canvas font shaping */
function renderArabicBannerCanvas(
  widthPx: number,
  heightPx: number,
  draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void
): string {
  const canvas = document.createElement('canvas');
  canvas.width = widthPx;
  canvas.height = heightPx;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  draw(ctx, widthPx, heightPx);
  return canvas.toDataURL('image/png');
}

/**
 * High-fidelity browser PDF exporter:
 * 1. If `[data-pdf-page]` paginated sections exist and row count is moderate, renders each page independently
 *    with repeated table headers and zero mid-row splits.
 * 2. If `vectorOptions` is provided and either rows exceed DOM-capture safety threshold (>160 rows)
 *    or DOM capture fails on mobile WebViews, transparently generates a searchable vector Arabic PDF
 *    with embedded NotoNaskhArabic TTF fonts.
 */
export async function downloadReportPdfFromElement(
  element: HTMLElement,
  filename: string,
  options?: {
    title?: string;
    subtitle?: string;
    dateLabel?: string;
    pageSize?: 'a4' | 'a3' | 'letter';
    orientation?: 'portrait' | 'landscape';
    margins?: { top: number; bottom: number; left: number; right: number };
    vectorFallbackOptions?: Omit<VectorPdfExportOptions, 'filename'>;
  }
): Promise<GeneratedExportFile> {
  const title = options?.title || 'صندوق الإشراف – ذوي محسن';
  const subtitle = options?.subtitle || '';
  const dateLabel = options?.dateLabel || new Date().toLocaleDateString('ar-SA');
  const pageSize = options?.pageSize || 'a4';
  const orientation = options?.orientation || 'portrait';
  const margins = options?.margins || { top: 20, bottom: 16, left: 12, right: 12 };

  // Large dataset optimization: use crisp searchable Vector PDF directly to prevent mobile WebView Canvas OOM
  if (
    options?.vectorFallbackOptions &&
    options.vectorFallbackOptions.rows.length > 160
  ) {
    return downloadVectorArabicReportPdf({
      ...options.vectorFallbackOptions,
      filename,
      orientation,
      pageSize,
    });
  }

  const originalDir = element.dir;
  const originalStyle = element.style.cssText;
  element.dir = 'rtl';
  element.style.cssText = `${originalStyle}; direction: rtl;`;

  try {
    const pdf = new jsPDF({
      orientation,
      unit: 'mm',
      format: pageSize,
    });

    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const contentWidth = pageWidth - margins.left - margins.right;
    const availableHeightMm = pageHeight - margins.top - margins.bottom;
    const headerHeightMm = 14;
    const footerHeightMm = 10;

    const addArabicHeaderFooter = (pageNum: number, pagesTotal: number) => {
      const headerImg = renderArabicBannerCanvas(1400, 96, (ctx, w, h) => {
        ctx.fillStyle = '#EAF3FC';
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = '#123B70';
        ctx.fillRect(0, h - 4, w, 4);

        ctx.direction = 'rtl';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#123B70';
        ctx.font = '700 28px "Cairo", "IBM Plex Sans Arabic", sans-serif';
        ctx.fillText(title, w - 36, subtitle ? h * 0.38 : h * 0.5);

        if (subtitle) {
          ctx.fillStyle = '#2878C8';
          ctx.font = '600 21px "IBM Plex Sans Arabic", "Cairo", sans-serif';
          ctx.fillText(subtitle, w - 36, h * 0.72);
        }

        ctx.textAlign = 'left';
        ctx.fillStyle = '#4A5568';
        ctx.font = '500 21px "IBM Plex Sans Arabic", "Cairo", sans-serif';
        ctx.fillText(dateLabel, 36, h * 0.52);
      });

      if (headerImg) {
        pdf.addImage(headerImg, 'PNG', 0, 0, pageWidth, headerHeightMm, undefined, 'FAST');
      }

      const footerImg = renderArabicBannerCanvas(1400, 64, (ctx, w, h) => {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = '#CBD5E1';
        ctx.fillRect(36, 4, w - 72, 2);

        ctx.direction = 'rtl';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#4A5568';
        ctx.font = '600 20px "IBM Plex Sans Arabic", "Cairo", sans-serif';

        ctx.textAlign = 'right';
        ctx.fillText('صندوق الإشراف – ذوي محسن', w - 36, h * 0.58);

        ctx.textAlign = 'left';
        ctx.fillText(`صفحة ${pageNum} من ${pagesTotal}`, 36, h * 0.58);
      });

      if (footerImg) {
        pdf.addImage(
          footerImg,
          'PNG',
          0,
          pageHeight - footerHeightMm - 1,
          pageWidth,
          footerHeightMm,
          undefined,
          'FAST'
        );
      }
    };

    const paginatedElements = Array.from(
      element.querySelectorAll<HTMLElement>('[data-pdf-page]')
    );

    if (paginatedElements.length > 0) {
      const totalPages = paginatedElements.length;
      for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
        if (pageIdx > 0) pdf.addPage();
        const pageEl = paginatedElements[pageIdx];
        const captureWidth = Math.max(pageEl.scrollWidth, 920);
        const canvas = await html2canvas(pageEl, {
          scale: 2,
          useCORS: true,
          backgroundColor: '#ffffff',
          logging: false,
          width: captureWidth,
          windowWidth: captureWidth,
        });
        if (canvas.width === 0 || canvas.height === 0) {
          throw new Error('تعذر التقاط محتوى صفحة التقرير');
        }
        const imgData = canvas.toDataURL('image/png', 0.95);
        const rawMmHeight = (canvas.height / canvas.width) * contentWidth;
        const drawScale = rawMmHeight > availableHeightMm ? availableHeightMm / rawMmHeight : 1;
        const drawW = contentWidth * drawScale;
        const drawH = rawMmHeight * drawScale;
        const drawX = margins.left + (contentWidth - drawW) / 2;

        pdf.addImage(imgData, 'PNG', drawX, margins.top, drawW, drawH, undefined, 'FAST');
        addArabicHeaderFooter(pageIdx + 1, totalPages);
      }
    } else {
      const captureWidth = Math.max(element.scrollWidth, 920);
      const canvas = await html2canvas(element, {
        scale: 2,
        useCORS: true,
        backgroundColor: '#ffffff',
        logging: false,
        width: captureWidth,
        windowWidth: captureWidth,
      });

      if (canvas.width === 0 || canvas.height === 0) {
        throw new Error('تعذر التقاط محتوى التقرير للطباعة');
      }

      const pxPerMm = canvas.width / contentWidth;
      const sliceHeightPx = Math.max(1, Math.floor(availableHeightMm * pxPerMm));
      const totalPages = Math.max(1, Math.ceil(canvas.height / sliceHeightPx));

      for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
        if (pageIdx > 0) {
          pdf.addPage();
        }
        const sourceY = pageIdx * sliceHeightPx;
        const actualSliceHeightPx = Math.min(sliceHeightPx, canvas.height - sourceY);

        const pageCanvas = document.createElement('canvas');
        pageCanvas.width = canvas.width;
        pageCanvas.height = actualSliceHeightPx;
        const pageCtx = pageCanvas.getContext('2d');
        if (pageCtx) {
          pageCtx.fillStyle = '#FFFFFF';
          pageCtx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);
          pageCtx.drawImage(
            canvas,
            0,
            sourceY,
            canvas.width,
            actualSliceHeightPx,
            0,
            0,
            canvas.width,
            actualSliceHeightPx
          );
        }

        const sliceMmHeight = actualSliceHeightPx / pxPerMm;
        const sliceDataUrl = pageCanvas.toDataURL('image/png', 0.95);
        pdf.addImage(
          sliceDataUrl,
          'PNG',
          margins.left,
          margins.top,
          contentWidth,
          sliceMmHeight,
          undefined,
          'FAST'
        );

        addArabicHeaderFooter(pageIdx + 1, totalPages);
      }
    }

    const finalFilename = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
    const ab = pdf.output('arraybuffer') as ArrayBuffer;
    const bytes = new Uint8Array(ab);
    const blob = new Blob([new Uint8Array(bytes).buffer], { type: 'application/pdf' });
    triggerBlobDownload(blob, finalFilename);

    return {
      blob,
      bytes,
      filename: finalFilename,
      mimeType: 'application/pdf',
      pageCount: pdf.getNumberOfPages(),
    };
  } catch (err) {
    // Automatic resilient fallback to pure Vector Arabic PDF if DOM capture fails
    if (options?.vectorFallbackOptions) {
      return downloadVectorArabicReportPdf({
        ...options.vectorFallbackOptions,
        filename,
        orientation,
        pageSize,
      });
    }
    throw err;
  } finally {
    element.dir = originalDir || 'rtl';
    element.style.cssText = originalStyle;
  }
}
