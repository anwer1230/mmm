import { GoogleGenAI } from '@google/genai';
import { redactSecretsInText } from './proxy.ts';

export const MAX_OCR_FILE_BYTES = 18 * 1024 * 1024; // 18 MB (under Telegram Bot API 20 MB getFile limit)
export const TELEGRAM_SAFE_TEXT_CHUNK = 3900; // Under Telegram's 4096-char message limit
export const MAX_OCR_TELEGRAM_MESSAGES = 25;
export const OCR_MODEL = 'gemini-helium';

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/tiff',
  'image/heic',
  'image/heif',
]);

const EXT_TO_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

const OCR_SYSTEM_INSTRUCTION =
  'أنت محرك نسخ نصي (OCR) دقيق للغاية. مهمتك الوحيدة هي استخراج كل النص المرئي داخل الصورة أو ملف PDF كاملاً وحرفياً كما هو دون أي نقص أو اختصار أو ترجمة أو تلخيص أو إعادة صياغة أو شرح. ' +
  'التزم بما يلي حرفياً: ' +
  '1) انسخ كل كلمة ورقم ورمز وعلامة ترقيم وترويسة وتذييل وحاشية وكتابة يدوية وكل صفحة من صفحات الملف بالترتيب الطبيعي للقراءة. ' +
  '2) حافظ على اللغة الأصلية (عربي/إنجليزي/غيرها) والأخطاء الإملائية إن وُجدت والأسطر والفقرات كما هي. ' +
  '3) إذا وُجدت جداول أو قوائم فحافظ على ترتيبها بوضوح باستخدام الأسطر والفواصل المناسبة. ' +
  '4) لا تضف أي مقدمات أو خواتيم أو تعليقات مثل "إليك النص المستخرج". أعد النص الخام فقط. ' +
  '5) إذا كان الملف متعدد الصفحات فافصل بين الصفحات بسطر واضح مثل "--- صفحة 2 ---". ' +
  '6) إذا لم يوجد أي نص مقروء على الإطلاق، فأعد سلسلة فارغة فقط.';

const OCR_USER_PROMPT =
  'استخرج جميع النصوص الموجودة في هذا الملف كاملةً وحرفياً كما هي بالضبط، دون إضافة أو حذف أو تلخيص.';

export type SupportedOcrKind = 'image' | 'document';

export interface OcrFileDescriptor {
  kind: SupportedOcrKind;
  mimeType: string;
}

export class OcrError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'OcrError';
    this.statusCode = statusCode;
  }
}

let cachedClient: GoogleGenAI | null = null;
let cachedApiKey = '';

function getGeminiApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim() || '';
  if (!key || key.includes('MY_GEMINI') || key.includes('ضع_')) return null;
  return key;
}

export function isOcrConfigured(): boolean {
  return getGeminiApiKey() !== null;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new OcrError(
      'خدمة استخراج النص غير مفعّلة بعد لأن متغير GEMINI_API_KEY غير مضبوط في إعدادات الخادم.',
      503
    );
  }
  if (!cachedClient || cachedApiKey !== apiKey) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
    cachedApiKey = apiKey;
  }
  return cachedClient;
}

function getFileExt(fileName?: string): string {
  if (!fileName) return '';
  const idx = fileName.lastIndexOf('.');
  if (idx < 0) return '';
  return fileName.slice(idx).toLowerCase().trim();
}

export function resolveSupportedOcrMime(
  rawMimeType?: string,
  fileName?: string
): OcrFileDescriptor | null {
  const normalized = (rawMimeType ?? '').toLowerCase().split(';')[0].trim();

  if (normalized === 'application/pdf') {
    return { kind: 'document', mimeType: 'application/pdf' };
  }
  if (normalized === 'image/jpg') {
    return { kind: 'image', mimeType: 'image/jpeg' };
  }
  if (ALLOWED_IMAGE_MIME_TYPES.has(normalized)) {
    return { kind: 'image', mimeType: normalized };
  }

  // Fallback to filename extension when Telegram sends application/octet-stream
  const ext = getFileExt(fileName);
  const mapped = EXT_TO_MIME[ext];
  if (mapped === 'application/pdf') {
    return { kind: 'document', mimeType: 'application/pdf' };
  }
  if (mapped && ALLOWED_IMAGE_MIME_TYPES.has(mapped)) {
    return { kind: 'image', mimeType: mapped };
  }

  return null;
}

/**
 * Inspect file header magic bytes so untrusted uploads match the declared image/PDF format.
 */
export function verifyFileMagicBytes(buffer: Buffer, expectedMime: string): boolean {
  if (buffer.byteLength < 8) return false;

  if (expectedMime === 'application/pdf') {
    // Allow optional leading whitespace/BOM before %PDF-
    const head = buffer.subarray(0, 1024).toString('latin1');
    return head.includes('%PDF-');
  }
  if (expectedMime === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (expectedMime === 'image/png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (expectedMime === 'image/gif') {
    const sig = buffer.subarray(0, 6).toString('ascii');
    return sig === 'GIF87a' || sig === 'GIF89a';
  }
  if (expectedMime === 'image/webp') {
    return (
      buffer.byteLength >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (expectedMime === 'image/bmp') {
    return buffer[0] === 0x42 && buffer[1] === 0x4d;
  }
  if (expectedMime === 'image/tiff') {
    return (
      (buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) ||
      (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a)
    );
  }
  if (expectedMime === 'image/heic' || expectedMime === 'image/heif') {
    return buffer.byteLength >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  }
  return false;
}

function getErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { status?: unknown; statusCode?: unknown; code?: unknown };
  if (typeof e.status === 'number') return e.status;
  if (typeof e.statusCode === 'number') return e.statusCode;
  if (typeof e.code === 'number') return e.code;
  return undefined;
}

function isTransientError(err: unknown): boolean {
  const status = getErrorStatus(err);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  return (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('temporarily unavailable')
  );
}

function mapGeminiError(err: unknown): OcrError {
  if (err instanceof OcrError) return err;
  const status = getErrorStatus(err);
  const rawMsg = err instanceof Error ? err.message : String(err);
  const upper = rawMsg.toUpperCase();

  if (status === 401 || status === 403 || upper.includes('PERMISSION_DENIED') || upper.includes('API_KEY_INVALID')) {
    if (upper.includes('BILLING') || upper.includes('FREE TIER') || upper.includes('PROJECT-UNAVAILABLE')) {
      return new OcrError(
        'الطبقة المجانية غير متاحة لهذا المفتاح حالياً. يرجى تفعيل الفوترة أو اختيار مفتاح Gemini مفعّل من لوحة Settings > Secrets (أو في بيئة Render).',
        403
      );
    }
    return new OcrError(
      'مفتاح GEMINI_API_KEY غير صالح أو غير مصرح له. يرجى التحقق منه في لوحة Settings > Secrets (أو في بيئة Render).',
      403
    );
  }
  if (status === 429 || upper.includes('RESOURCE_EXHAUSTED')) {
    return new OcrError(
      'تم تجاوز حد الطلبات المسموح حالياً لاستخراج النص. انتظر قليلاً ثم أعد المحاولة.',
      429
    );
  }
  if (status === 400 && (upper.includes('INVALID_ARGUMENT') || upper.includes('PDF') || upper.includes('IMAGE'))) {
    return new OcrError(
      'تعذر قراءة هذا الملف (قد يكون تالفاً أو محمياً بكلمة مرور أو بصيغة غير مدعومة).',
      400
    );
  }
  console.error('[ocr] Gemini extraction failed:', redactSecretsInText(rawMsg));
  return new OcrError('تعذر استخراج النص من الملف حالياً. يرجى المحاولة مرة أخرى.', 502);
}

function extractInteractionText(interaction: {
  output_text?: string;
  steps?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
}): string {
  if (typeof interaction.output_text === 'string' && interaction.output_text.trim()) {
    return interaction.output_text.replace(/\r\n/g, '\n').trim();
  }
  if (Array.isArray(interaction.steps)) {
    const parts: string[] = [];
    for (const step of interaction.steps) {
      if (step?.type === 'model_output' && Array.isArray(step.content)) {
        for (const block of step.content) {
          if (block?.type === 'text' && typeof block.text === 'string') {
            parts.push(block.text);
          }
        }
      }
    }
    const joined = parts.join('\n').replace(/\r\n/g, '\n').trim();
    if (joined) return joined;
  }
  return '';
}

/**
 * Extract all text verbatim from an image or PDF buffer using Gemini Interactions API.
 */
export async function extractVerbatimTextFromBuffer(
  buffer: Buffer,
  descriptor: OcrFileDescriptor
): Promise<string> {
  if (!buffer || buffer.byteLength === 0) {
    throw new OcrError('الملف المرسل فارغ.', 400);
  }
  if (buffer.byteLength > MAX_OCR_FILE_BYTES) {
    throw new OcrError(
      `حجم الملف يتجاوز الحد المسموح (${Math.round(MAX_OCR_FILE_BYTES / (1024 * 1024))} MB).`,
      413
    );
  }
  if (!verifyFileMagicBytes(buffer, descriptor.mimeType)) {
    throw new OcrError('محتوى الملف لا يطابق صيغة صورة أو PDF صالحة.', 400);
  }

  const ai = getGeminiClient();
  const base64Data = buffer.toString('base64');

  const inputBlock =
    descriptor.kind === 'document'
      ? {
          type: 'document' as const,
          mime_type: descriptor.mimeType,
          data: base64Data,
        }
      : {
          type: 'image' as const,
          mime_type: descriptor.mimeType,
          data: base64Data,
        };

  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const interaction = await ai.interactions.create({
        model: OCR_MODEL,
        system_instruction: OCR_SYSTEM_INSTRUCTION,
        input: [
          inputBlock,
          {
            type: 'text',
            text: OCR_USER_PROMPT,
          },
        ],
        generation_config: {
          thinking_level: 'low',
        },
        store: false,
      });

      return extractInteractionText(
        interaction as {
          output_text?: string;
          steps?: Array<{
            type?: string;
            content?: Array<{ type?: string; text?: string }>;
          }>;
        }
      );
    } catch (err) {
      lastErr = err;
      if (attempt < 2 && isTransientError(err)) {
        const delayMs = 600 * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw mapGeminiError(err);
    }
  }

  throw mapGeminiError(lastErr);
}

/**
 * Split extracted text into Telegram-safe chunks without losing a single character,
 * preferring paragraph breaks, line breaks, and whitespace boundaries.
 */
export function splitTextForTelegram(
  fullText: string,
  maxChunkLen = TELEGRAM_SAFE_TEXT_CHUNK
): string[] {
  const text = fullText.trim();
  if (!text) return [];
  if (text.length <= maxChunkLen) return [text];

  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    if (cursor + maxChunkLen >= text.length) {
      const tail = text.slice(cursor);
      if (tail.length > 0) chunks.push(tail);
      break;
    }

    const sliceEnd = cursor + maxChunkLen;
    const minBreak = cursor + Math.floor(maxChunkLen * 0.55);

    let splitAt = text.lastIndexOf('\n\n', sliceEnd);
    if (splitAt < minBreak) splitAt = text.lastIndexOf('\n', sliceEnd);
    if (splitAt < minBreak) splitAt = text.lastIndexOf(' ', sliceEnd);

    if (splitAt < minBreak) {
      // Avoid cutting a UTF-16 surrogate pair in half
      let hardEnd = sliceEnd;
      const code = text.charCodeAt(hardEnd - 1);
      if (code >= 0xd800 && code <= 0xdbff) hardEnd -= 1;
      chunks.push(text.slice(cursor, hardEnd));
      cursor = hardEnd;
    } else {
      chunks.push(text.slice(cursor, splitAt));
      cursor = splitAt + (text[splitAt] === '\n' || text[splitAt] === ' ' ? 1 : 0);
      while (cursor < text.length && text[cursor] === '\n' && text[splitAt] === '\n') {
        cursor++;
      }
    }
  }

  return chunks.filter((c) => c.length > 0);
}
