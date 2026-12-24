import {
  AlignmentType,
  BorderStyle,
  Document,
  Packer,
  Paragraph,
  TextRun,
} from 'docx';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import bidiFactory from 'bidi-js';

export type DocExportFormat = 'docx' | 'pdf';

export interface DocumentTextBlock {
  label?: string;
  text: string;
}

export const MAX_DOC_EXPORT_CHARS = 250_000;
export const MAX_DOC_BLOCKS = 100;

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const ARABIC_CODEPOINT_RE =
  /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/u;
const INVALID_XML_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const bidi = bidiFactory();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = path.resolve(__dirname, 'assets', 'fonts');

const FONT_PATHS = {
  arRegular: [
    path.join(FONTS_DIR, 'NotoSansArabic-Regular.ttf'),
    '/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf',
  ],
  arBold: [
    path.join(FONTS_DIR, 'NotoSansArabic-Bold.ttf'),
    '/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf',
  ],
  latinRegular: [
    path.join(FONTS_DIR, 'DejaVuSans.ttf'),
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  ],
  latinBold: [
    path.join(FONTS_DIR, 'DejaVuSans-Bold.ttf'),
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  ],
};

function resolveFontPath(candidates: string[]): string {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Required font file not found: ${candidates[0]}`);
}

export function sanitizeDocumentText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(INVALID_XML_CONTROL_RE, '').trim();
}

export function hasArabicText(text: string): boolean {
  return ARABIC_CHAR_RE.test(text);
}

export function buildExportFilename(format: DocExportFormat, title?: string): string {
  const safeBase = (title ?? 'selected_texts')
    .replace(/\.[^.]+$/, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const stamp = new Date().toISOString().slice(0, 10);
  return `${safeBase || 'document'}_${stamp}.${format}`;
}

function normalizeBlocks(blocks: DocumentTextBlock[]): DocumentTextBlock[] {
  const cleaned: DocumentTextBlock[] = [];
  let totalChars = 0;

  for (const block of blocks) {
    if (cleaned.length >= MAX_DOC_BLOCKS) break;
    const text = sanitizeDocumentText(block.text);
    if (!text) continue;
    const remaining = MAX_DOC_EXPORT_CHARS - totalChars;
    if (remaining <= 0) break;
    const sliced = text.length > remaining ? text.slice(0, remaining) : text;
    totalChars += sliced.length;
    cleaned.push({
      label: block.label ? sanitizeDocumentText(block.label).slice(0, 80) : undefined,
      text: sliced,
    });
  }

  return cleaned;
}

function formatArabicDate(): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 16).replace('T', ' ');
  }
}

/**
 * Generate a real OOXML Word (.docx) document with full RTL Arabic + mixed LTR support.
 */
export async function generateDocxBuffer(
  rawBlocks: DocumentTextBlock[],
  title = 'النصوص المحددة'
): Promise<Buffer> {
  const blocks = normalizeBlocks(rawBlocks);
  if (blocks.length === 0) {
    throw new Error('لا توجد نصوص صالحة للتحويل إلى ملف Word.');
  }

  const safeTitle = sanitizeDocumentText(title) || 'النصوص المحددة';
  const titleRtl = hasArabicText(safeTitle);
  const children: Paragraph[] = [];

  children.push(
    new Paragraph({
      bidirectional: titleRtl,
      alignment: titleRtl ? AlignmentType.RIGHT : AlignmentType.LEFT,
      spacing: { after: 100 },
      children: [
        new TextRun({
          text: safeTitle,
          bold: true,
          size: 32,
          color: '0F172A',
          rightToLeft: titleRtl,
          font: {
            ascii: 'Calibri',
            hAnsi: 'Calibri',
            cs: 'Arial',
          },
        }),
      ],
    })
  );

  children.push(
    new Paragraph({
      bidirectional: true,
      alignment: AlignmentType.RIGHT,
      spacing: { after: 280 },
      border: {
        bottom: {
          color: 'CBD5E1',
          space: 6,
          style: BorderStyle.SINGLE,
          size: 6,
        },
      },
      children: [
        new TextRun({
          text: `عدد النصوص: ${blocks.length}  ·  تاريخ الإنشاء: ${formatArabicDate()}`,
          size: 18,
          color: '64748B',
          rightToLeft: true,
          font: {
            ascii: 'Calibri',
            hAnsi: 'Calibri',
            cs: 'Arial',
          },
        }),
      ],
    })
  );

  blocks.forEach((block, idx) => {
    if (blocks.length > 1) {
      const sectionHeading = block.label ? `${idx + 1}. ${block.label}` : `النص رقم ${idx + 1}`;
      const headRtl = hasArabicText(sectionHeading);
      children.push(
        new Paragraph({
          bidirectional: headRtl,
          alignment: headRtl ? AlignmentType.RIGHT : AlignmentType.LEFT,
          spacing: { before: idx === 0 ? 60 : 240, after: 80 },
          children: [
            new TextRun({
              text: sectionHeading,
              bold: true,
              size: 24,
              color: '0369A1',
              rightToLeft: headRtl,
              font: {
                ascii: 'Calibri',
                hAnsi: 'Calibri',
                cs: 'Arial',
              },
            }),
          ],
        })
      );
    }

    const lines = block.text.split('\n');
    for (const line of lines) {
      if (!line.trim()) {
        children.push(new Paragraph({ spacing: { after: 80 }, children: [] }));
        continue;
      }
      const lineRtl = hasArabicText(line);
      children.push(
        new Paragraph({
          bidirectional: lineRtl,
          alignment: lineRtl ? AlignmentType.RIGHT : AlignmentType.LEFT,
          spacing: { after: 90, line: 340 },
          children: [
            new TextRun({
              text: line,
              size: 22,
              color: '1E293B',
              rightToLeft: lineRtl,
              font: {
                ascii: 'Calibri',
                hAnsi: 'Calibri',
                cs: 'Arial',
              },
            }),
          ],
        })
      );
    }

    if (blocks.length > 1 && idx < blocks.length - 1) {
      children.push(
        new Paragraph({
          spacing: { before: 120, after: 120 },
          border: {
            bottom: {
              color: 'E2E8F0',
              space: 4,
              style: BorderStyle.SINGLE,
              size: 4,
            },
          },
          children: [],
        })
      );
    }
  });

  const doc = new Document({
    creator: 'أنور ميديا',
    title: safeTitle,
    sections: [
      {
        properties: {
          page: {
            margin: {
              top: 1080,
              right: 1080,
              bottom: 1080,
              left: 1080,
            },
          },
        },
        children,
      },
    ],
  });

  const buffer = await Packer.toBuffer(doc);
  return Buffer.from(buffer);
}

interface VisualRun {
  text: string;
  level: number;
  isRtl: boolean;
  isArabicScript: boolean;
}

function splitRunsByScriptAndFont(text: string, level: number, isRtl: boolean): VisualRun[] {
  if (!text) return [];
  const runs: VisualRun[] = [];
  let currentText = '';
  let currentAr = false;

  for (const ch of text) {
    const isAr = ARABIC_CODEPOINT_RE.test(ch);
    if (!currentText) {
      currentText = ch;
      currentAr = isAr;
      continue;
    }
    if (isAr === currentAr) {
      currentText += ch;
    } else {
      runs.push({ text: currentText, level, isRtl, isArabicScript: currentAr });
      currentText = ch;
      currentAr = isAr;
    }
  }
  if (currentText) {
    runs.push({ text: currentText, level, isRtl, isArabicScript: currentAr });
  }
  return runs;
}

/**
 * Reorder a single visual line using Unicode BiDi Algorithm (L2 rule + bracket mirroring),
 * then split into script-pure font runs so Arabic uses Noto Sans Arabic and Latin/symbols use DejaVu Sans.
 */
function buildVisualRuns(line: string, baseDir: 'rtl' | 'ltr'): VisualRun[] {
  if (!line) return [];
  const chars = Array.from(line);
  const embedding = bidi.getEmbeddingLevels(line, baseDir);
  const levels = embedding.levels;

  // Group into contiguous embedding-level runs (using UTF-16 code unit indexing carefully)
  interface LevelRun {
    text: string;
    level: number;
  }
  const levelRuns: LevelRun[] = [];
  let utf16Index = 0;
  let maxLevel = 0;

  for (const ch of chars) {
    const lvl = levels[utf16Index] ?? (baseDir === 'rtl' ? 1 : 0);
    utf16Index += ch.length;
    if (lvl > maxLevel) maxLevel = lvl;

    // Mirror brackets in RTL runs (odd embedding level)
    const displayChar = lvl % 2 === 1 ? bidi.getMirroredCharacter(ch) || ch : ch;

    const prev = levelRuns[levelRuns.length - 1];
    if (prev && prev.level === lvl) {
      prev.text += displayChar;
    } else {
      levelRuns.push({ text: displayChar, level: lvl });
    }
  }

  // BiDi Rule L2: reverse contiguous sequences of runs from highest level down to 1
  for (let lvl = maxLevel; lvl >= 1; lvl--) {
    let i = 0;
    while (i < levelRuns.length) {
      if (levelRuns[i].level >= lvl) {
        let j = i;
        while (j + 1 < levelRuns.length && levelRuns[j + 1].level >= lvl) {
          j++;
        }
        let l = i;
        let r = j;
        while (l < r) {
          const tmp = levelRuns[l];
          levelRuns[l] = levelRuns[r];
          levelRuns[r] = tmp;
          l++;
          r--;
        }
        i = j + 1;
      } else {
        i++;
      }
    }
  }

  // Within an RTL level run, reverse sub-run order and reverse neutral/punctuation sub-run chars
  // (e.g. ". " -> " .") so dots, commas, and spaces attach to the preceding RTL word.
  const finalRuns: VisualRun[] = [];
  for (const run of levelRuns) {
    const isRtl = run.level % 2 === 1;
    const subRuns = splitRunsByScriptAndFont(run.text, run.level, isRtl);
    if (isRtl) {
      subRuns.reverse();
      for (const sr of subRuns) {
        if (!sr.isArabicScript) {
          sr.text = Array.from(sr.text).reverse().join('');
        }
      }
    }
    finalRuns.push(...subRuns);
  }

  return finalRuns;
}

function choosePdfFont(run: VisualRun, bold: boolean): string {
  if (run.isArabicScript) {
    return bold ? 'ArBold' : 'ArRegular';
  }
  return bold ? 'LatinBold' : 'LatinRegular';
}

function measureRunWidth(
  doc: PDFKit.PDFDocument,
  run: VisualRun,
  fontSize: number,
  bold: boolean
): number {
  const fontName = choosePdfFont(run, bold);
  doc.font(fontName).fontSize(fontSize);
  return doc.widthOfString(run.text);
}

function measureLineWidth(
  doc: PDFKit.PDFDocument,
  text: string,
  fontSize: number,
  bold: boolean,
  baseDir: 'rtl' | 'ltr'
): number {
  const runs = buildVisualRuns(text, baseDir);
  let total = 0;
  for (const run of runs) {
    total += measureRunWidth(doc, run, fontSize, bold);
  }
  return total;
}

function wrapLogicalLine(
  doc: PDFKit.PDFDocument,
  line: string,
  maxWidth: number,
  fontSize: number,
  bold: boolean,
  baseDir: 'rtl' | 'ltr'
): string[] {
  const trimmed = line.replace(/\t/g, '    ');
  if (!trimmed.trim()) return [''];
  if (measureLineWidth(doc, trimmed, fontSize, bold, baseDir) <= maxWidth) {
    return [trimmed];
  }

  const words = trimmed.split(/(\s+)/).filter((part) => part.length > 0);
  const lines: string[] = [];
  let current = '';

  const pushHardSplit = (longToken: string): void => {
    let chunk = '';
    for (const ch of Array.from(longToken)) {
      const candidate = chunk + ch;
      if (chunk && measureLineWidth(doc, candidate, fontSize, bold, baseDir) > maxWidth) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk = candidate;
      }
    }
    if (chunk) current = chunk;
  };

  for (const token of words) {
    const candidate = current + token;
    if (measureLineWidth(doc, candidate, fontSize, bold, baseDir) <= maxWidth) {
      current = candidate;
      continue;
    }

    if (current.trim().length > 0) {
      lines.push(current.trimEnd());
      current = '';
    }

    if (token.trim().length === 0) continue;

    if (measureLineWidth(doc, token, fontSize, bold, baseDir) <= maxWidth) {
      current = token;
    } else {
      pushHardSplit(token);
    }
  }

  if (current.trim().length > 0) {
    lines.push(current.trimEnd());
  }

  return lines.length > 0 ? lines : [trimmed];
}

function drawBidiLine(
  doc: PDFKit.PDFDocument,
  line: string,
  opts: {
    xLeft: number;
    maxWidth: number;
    y: number;
    fontSize: number;
    bold: boolean;
    color: string;
    baseDir: 'rtl' | 'ltr';
  }
): void {
  if (!line.trim()) return;
  const runs = buildVisualRuns(line, opts.baseDir);
  const widths = runs.map((run) => measureRunWidth(doc, run, opts.fontSize, opts.bold));
  const totalWidth = widths.reduce((sum, w) => sum + w, 0);

  let x = opts.baseDir === 'rtl' ? opts.xLeft + Math.max(0, opts.maxWidth - totalWidth) : opts.xLeft;

  doc.fillColor(opts.color);
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    const fontName = choosePdfFont(run, opts.bold);
    doc.font(fontName).fontSize(opts.fontSize);
    doc.text(run.text, x, opts.y, {
      lineBreak: false,
    });
    x += widths[i];
  }
}

/**
 * Generate a real A4 PDF document with properly shaped RTL Arabic + mixed LTR English/numbers.
 */
export async function generatePdfBuffer(
  rawBlocks: DocumentTextBlock[],
  title = 'النصوص المحددة'
): Promise<Buffer> {
  const blocks = normalizeBlocks(rawBlocks);
  if (blocks.length === 0) {
    throw new Error('لا توجد نصوص صالحة للتحويل إلى ملف PDF.');
  }

  const safeTitle = sanitizeDocumentText(title) || 'النصوص المحددة';
  const arRegularPath = resolveFontPath(FONT_PATHS.arRegular);
  const arBoldPath = resolveFontPath(FONT_PATHS.arBold);
  const latinRegularPath = resolveFontPath(FONT_PATHS.latinRegular);
  const latinBoldPath = resolveFontPath(FONT_PATHS.latinBold);

  const doc = new PDFDocument({
    size: 'A4',
    margin: 48,
    bufferPages: true,
    info: {
      Title: safeTitle,
      Author: 'أنور ميديا',
    },
  });

  const chunks: Buffer[] = [];
  const donePromise = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  doc.registerFont('ArRegular', arRegularPath);
  doc.registerFont('ArBold', arBoldPath);
  doc.registerFont('LatinRegular', latinRegularPath);
  doc.registerFont('LatinBold', latinBoldPath);

  const pageLeft = 48;
  const pageRight = doc.page.width - 48;
  const maxWidth = pageRight - pageLeft;
  const pageTop = 48;
  const pageBottom = doc.page.height - 54;
  let y = pageTop;

  const ensureSpace = (needed: number): void => {
    if (y + needed > pageBottom) {
      doc.addPage();
      y = pageTop;
    }
  };

  // Document title
  const titleDir = hasArabicText(safeTitle) ? 'rtl' : 'ltr';
  const titleLines = wrapLogicalLine(doc, safeTitle, maxWidth, 18, true, titleDir);
  for (const tLine of titleLines) {
    ensureSpace(28);
    drawBidiLine(doc, tLine, {
      xLeft: pageLeft,
      maxWidth,
      y,
      fontSize: 18,
      bold: true,
      color: '#0F172A',
      baseDir: titleDir,
    });
    y += 28;
  }

  // Metadata subtitle
  const metaText = `عدد النصوص: ${blocks.length} · تاريخ الإنشاء: ${formatArabicDate()}`;
  ensureSpace(22);
  drawBidiLine(doc, metaText, {
    xLeft: pageLeft,
    maxWidth,
    y,
    fontSize: 9.5,
    bold: false,
    color: '#64748B',
    baseDir: 'rtl',
  });
  y += 20;

  // Header divider
  doc.strokeColor('#CBD5E1').lineWidth(0.8).moveTo(pageLeft, y).lineTo(pageRight, y).stroke();
  y += 16;

  // Body blocks
  blocks.forEach((block, idx) => {
    if (blocks.length > 1) {
      const heading = block.label ? `${idx + 1}. ${block.label}` : `النص رقم ${idx + 1}`;
      const headDir = hasArabicText(heading) ? 'rtl' : 'ltr';
      const headLines = wrapLogicalLine(doc, heading, maxWidth, 12.5, true, headDir);
      ensureSpace(headLines.length * 20 + 16);
      for (const hLine of headLines) {
        drawBidiLine(doc, hLine, {
          xLeft: pageLeft,
          maxWidth,
          y,
          fontSize: 12.5,
          bold: true,
          color: '#0369A1',
          baseDir: headDir,
        });
        y += 21;
      }
      y += 4;
    }

    const paragraphs = block.text.split('\n');
    for (const para of paragraphs) {
      if (!para.trim()) {
        y += 8;
        ensureSpace(14);
        continue;
      }
      const pDir = hasArabicText(para) ? 'rtl' : 'ltr';
      const wrapped = wrapLogicalLine(doc, para, maxWidth, 11.5, false, pDir);
      for (const wLine of wrapped) {
        ensureSpace(20);
        drawBidiLine(doc, wLine, {
          xLeft: pageLeft,
          maxWidth,
          y,
          fontSize: 11.5,
          bold: false,
          color: '#1E293B',
          baseDir: pDir,
        });
        y += 19;
      }
      y += 3;
    }

    if (blocks.length > 1 && idx < blocks.length - 1) {
      y += 10;
      ensureSpace(18);
      doc.strokeColor('#E2E8F0').lineWidth(0.6).moveTo(pageLeft, y).lineTo(pageRight, y).stroke();
      y += 14;
    }
  });

  // Footer page numbers across all buffered pages
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const footerText = `صفحة ${i + 1} من ${range.count}`;
    const footerY = doc.page.height - 34;
    doc.strokeColor('#F1F5F9').lineWidth(0.5).moveTo(pageLeft, footerY - 8).lineTo(pageRight, footerY - 8).stroke();
    drawBidiLine(doc, footerText, {
      xLeft: pageLeft,
      maxWidth,
      y: footerY,
      fontSize: 8.5,
      bold: false,
      color: '#64748B',
      baseDir: 'rtl',
    });
  }

  doc.end();
  return donePromise;
}
