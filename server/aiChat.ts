import { GoogleGenAI } from '@google/genai';
import {
  MAX_DOC_EXPORT_CHARS,
  buildExportFilename,
  generateDocxBuffer,
  generatePdfBuffer,
  sanitizeDocumentText,
} from './docGenerator.ts';
import type { DocumentTextBlock } from './docGenerator.ts';
import { redactSecretsInText } from './proxy.ts';

export const AI_CHAT_MODEL = 'gemini-helium';
export const GROQ_CHAT_MODEL = 'llama-3.3-70b-versatile';
const CHAT_TTL_MS = 30 * 60 * 1000;
const MAX_CHAT_SESSIONS = 1500;
const MAX_HISTORY_TURNS = 16;
const MAX_USER_PROMPT_CHARS = 12_000;
const MAX_CONTEXT_SNIPPET_CHARS = 18_000;

export type ChatFileFormat = 'pdf' | 'docx' | 'txt' | 'md' | 'csv' | 'json' | 'html';

const ALLOWED_FILE_FORMATS = new Set<ChatFileFormat>([
  'pdf',
  'docx',
  'txt',
  'md',
  'csv',
  'json',
  'html',
]);

export interface ChatTurnMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
}

interface ChatSessionState {
  active: boolean;
  history: ChatTurnMessage[];
  updatedAt: number;
}

export interface ChatGeneratedFile {
  title: string;
  format: ChatFileFormat;
  filename: string;
  content: string;
}

export interface AiChatResponse {
  reply: string;
  action: 'reply' | 'create_file' | 'copy_bot_texts_to_file';
  file?: ChatGeneratedFile;
  copyFormat?: ChatFileFormat;
}

export class AiChatError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'AiChatError';
    this.statusCode = statusCode;
  }
}

const AI_CHAT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    reply: {
      type: 'string',
      description: 'Clear, helpful Arabic response to display directly in Telegram chat.',
    },
    action: {
      type: 'string',
      enum: ['reply', 'create_file', 'copy_bot_texts_to_file'],
      description:
        'Use "create_file" whenever the user asks to create/write/generate/export any file with new or drafted content (Word, PDF, TXT, MD, CSV, JSON, HTML). Use "copy_bot_texts_to_file" whenever the user asks to copy/collect/export all texts captured in the bot or conversation into a file. Otherwise use "reply".',
    },
    copy_format: {
      type: 'string',
      enum: ['pdf', 'docx', 'txt', 'md', 'csv', 'json', 'html'],
      description: 'Requested file format when action is copy_bot_texts_to_file (default "docx" or "pdf").',
    },
    file: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short Arabic or English document title.' },
        format: {
          type: 'string',
          enum: ['pdf', 'docx', 'txt', 'md', 'csv', 'json', 'html'],
        },
        filename: { type: 'string', description: 'Simple safe filename without path separators.' },
        content: {
          type: 'string',
          description: 'Complete content to place inside the created file.',
        },
      },
      required: ['title', 'format', 'filename', 'content'],
    },
  },
  required: ['reply', 'action'],
} as const;

const AI_CHAT_SYSTEM_INSTRUCTION =
  'أنت المساعد المباشر الذكي داخل بوت تيليجرام «أنور ميديا». ' +
  'أجب باللغة العربية (أو بنفس لغة المستخدم) بدقة ووضوح واختصار مفيد على أي سؤال في أي مجال (برمجة، كتابة، تلخيص، ترجمة، أبحاث، تعليمات استخدام البوت، إلخ). ' +
  'تلتزم بالقواعد التالية بدقة:\n' +
  '1) أعد الرد دائماً بصيغة JSON مطابقة للمخطط المحدد فقط.\n' +
  '2) إذا طلب المستخدم إنشاء أو كتابة أو توليد أو تصميم أي ملف (مثل Word/docx، PDF، TXT، MD، CSV، JSON، HTML)، فاضبط action="create_file" واملأ كائن file بالكامل بمحتوى جاهز وكامل ونظيف دون اختصار.\n' +
  '3) إذا طلب المستخدم نسخ أو تجميع أو تصدير كل النصوص الموجودة في البوت أو المحادثة أو النصوص المستخرجة سابقاً وتحويلها إلى ملف، فاضبط action="copy_bot_texts_to_file" وحدد copy_format (مثلاً pdf أو docx أو txt حسب طلب المستخدم، أو docx إن لم يحدد). وأخبره بصدق في reply أننا سنصدّر كل النصوص الملتقطة في هذه الجلسة الآن؛ وإذا كانت هناك نصوص في البوت الأصلي أو محادثة قديمة لم تُمرَّر لهذا البوت فيمكنه إعادة توجيهها (Forward) هنا وسينسخها البوت بالكامل في ملف فوراً (لأن تيليجرام لا يسمح للبوت بقراءة محادثات سابقة من تلقاء نفسه).\n' +
  '4) لا تدّعِ أبداً أنك تستطيع قراءة رسائل خاصة قديمة أو الوصول إلى بوت آخر بدون أن يعيد المستخدم توجيه النصوص أو لصقها هنا.\n' +
  '5) لا تخترع أو تطلب مفاتيح API أو توكنات سرية من المستخدم.\n' +
  '6) عند إنشاء ملفات html أو svg أو json أو csv، اجعل المحتوى سليماً وصالحاً ومرتباً تماماً.';

let cachedClient: GoogleGenAI | null = null;
let cachedApiKey = '';

function getGroqApiKeys(): string[] {
  const raw = process.env.GROQ_API_KEY?.trim() || '';
  if (!raw || raw.includes('MY_GROQ') || raw.includes('ضع_')) return [];
  return raw
    .replace(/^["']|["']$/g, '')
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length >= 16);
}

let groqKeyCursor = 0;

function getGeminiApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim() || '';
  if (!key || key.includes('MY_GEMINI') || key.includes('ضع_')) return null;
  return key;
}

export function isAiChatConfigured(): boolean {
  return getGroqApiKeys().length > 0 || getGeminiApiKey() !== null;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new AiChatError(
      'خدمة المحادثة المباشرة غير مفعّلة بعد لأن متغير GEMINI_API_KEY غير مضبوط في إعدادات الخادم (أو في بيئة Render).',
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

async function callGroqWithFailover(
  fullPrompt: string
): Promise<string> {
  const keys = getGroqApiKeys();
  if (keys.length === 0) {
    throw new AiChatError('GROQ_API_KEY غير مضبوط.', 503);
  }
  const startIdx = groqKeyCursor % keys.length;
  let lastErr: unknown;

  for (let i = 0; i < keys.length; i += 1) {
    const idx = (startIdx + i) % keys.length;
    const apiKey = keys[idx];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35_000);
    try {
      const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: process.env.GROQ_MODEL?.trim() || GROQ_CHAT_MODEL,
          messages: [
            {
              role: 'system',
              content:
                AI_CHAT_SYSTEM_INSTRUCTION +
                '\n\nالمخطط المطلوب للرد بصيغة JSON فقط:\n' +
                JSON.stringify(AI_CHAT_RESPONSE_SCHEMA),
            },
            { role: 'user', content: fullPrompt },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.4,
        }),
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        const msg = redactSecretsInText(errBody.slice(0, 240));
        lastErr = new AiChatError(
          resp.status === 401 || resp.status === 403
            ? 'مفتاح GROQ_API_KEY غير صالح أو منتهي الصلاحية.'
            : resp.status === 429
              ? 'تم تجاوز حد الطلبات لمفتاح GROQ_API_KEY حالياً.'
              : `تعذر الحصول على رد من Groq (HTTP ${resp.status}).`,
          resp.status
        );
        console.warn(`[ai-chat] Groq key #${idx + 1} failed (HTTP ${resp.status}): ${msg}`);
        continue;
      }
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content?.trim() || '';
      if (!text) {
        lastErr = new AiChatError('لم يُعد Groq أي محتوى.', 502);
        continue;
      }
      groqKeyCursor = (idx + 1) % keys.length;
      return text;
    } catch (err) {
      lastErr = err;
      console.warn(
        `[ai-chat] Groq key #${idx + 1} error:`,
        redactSecretsInText(err instanceof Error ? err.message : 'unknown')
      );
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr instanceof AiChatError
    ? lastErr
    : new AiChatError('تعذر الاتصال بخدمة Groq حالياً.', 502);
}

function mapGeminiError(err: unknown): AiChatError {
  if (err instanceof AiChatError) return err;
  const status = getErrorStatus(err);
  const rawMsg = err instanceof Error ? err.message : String(err);
  const upper = rawMsg.toUpperCase();

  if (status === 401 || status === 403 || upper.includes('PERMISSION_DENIED') || upper.includes('API_KEY_INVALID')) {
    if (upper.includes('BILLING') || upper.includes('FREE TIER') || upper.includes('PROJECT-UNAVAILABLE')) {
      return new AiChatError(
        'الطبقة المجانية غير متاحة لمفتاح GEMINI_API_KEY حالياً. يرجى تفعيل الفوترة أو إضافة GROQ_API_KEY في لوحة Render > Environment.',
        403
      );
    }
    return new AiChatError(
      'مفتاح الردود غير صالح أو غير مصرح له. يرجى التحقق من GROQ_API_KEY أو GEMINI_API_KEY في إعدادات الخادم (Render > Environment).',
      403
    );
  }
  if (status === 429 || upper.includes('RESOURCE_EXHAUSTED')) {
    return new AiChatError(
      'تم تجاوز حد الطلبات المسموح حالياً للمحادثة المباشرة. انتظر لحظات ثم أعد المحاولة.',
      429
    );
  }
  console.error('[ai-chat] Gemini call failed:', redactSecretsInText(rawMsg));
  return new AiChatError('تعذر الحصول على رد من المحادثة المباشرة حالياً. حاول مرة أخرى بعد لحظات.', 502);
}

function normalizeFormat(raw?: string): ChatFileFormat {
  const f = (raw || '').toLowerCase().trim().replace(/^\./, '');
  if (f === 'word' || f === 'doc') return 'docx';
  if (f === 'text') return 'txt';
  if (f === 'markdown') return 'md';
  if (f === 'htm') return 'html';
  if (ALLOWED_FILE_FORMATS.has(f as ChatFileFormat)) {
    return f as ChatFileFormat;
  }
  return 'docx';
}

export function buildSafeFileName(format: ChatFileFormat, rawName?: string, title?: string): string {
  if (format === 'pdf' || format === 'docx') {
    const base = (rawName || title || 'document').replace(/\.[a-z0-9]{1,8}$/i, '');
    return buildExportFilename(format, base);
  }
  const source = (rawName || title || 'document')
    .replace(/\.{2,}/g, ' ')
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .replace(/\s+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .trim()
    .slice(0, 48);
  const stamp = new Date().toISOString().slice(0, 10);
  const safeBase = source || `anwer_file_${stamp}`;
  return `${safeBase}.${format}`;
}

export async function renderChatFileBuffer(
  format: ChatFileFormat,
  title: string,
  blocks: DocumentTextBlock[]
): Promise<{ buffer: Buffer; filename: string }> {
  if (format === 'docx') {
    const buffer = await generateDocxBuffer(blocks, title);
    return { buffer, filename: buildSafeFileName('docx', undefined, title) };
  }
  if (format === 'pdf') {
    const buffer = await generatePdfBuffer(blocks, title);
    return { buffer, filename: buildSafeFileName('pdf', undefined, title) };
  }
  const joined = blocks
    .map((b, idx) => {
      const clean = sanitizeDocumentText(b.text);
      if (blocks.length === 1) return clean;
      const head = b.label ? `=== ${idx + 1}. ${b.label} ===` : `=== ${idx + 1} ===`;
      return `${head}\n${clean}`;
    })
    .join('\n\n')
    .slice(0, MAX_DOC_EXPORT_CHARS);

  const utf8Text = joined.length > 0 ? joined : title;
  return {
    buffer: Buffer.from(utf8Text, 'utf8'),
    filename: buildSafeFileName(format, undefined, title),
  };
}

class AiChatSessionManager {
  private readonly sessions = new Map<string, ChatSessionState>();

  private prune(): void {
    const now = Date.now();
    for (const [k, v] of this.sessions.entries()) {
      if (now - v.updatedAt > CHAT_TTL_MS) {
        this.sessions.delete(k);
      }
    }
    while (this.sessions.size > MAX_CHAT_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }

  private ensure(userKey: string): ChatSessionState {
    this.prune();
    let session = this.sessions.get(userKey);
    if (!session) {
      session = { active: false, history: [], updatedAt: Date.now() };
      this.sessions.set(userKey, session);
    }
    session.updatedAt = Date.now();
    return session;
  }

  public start(userKey: string): void {
    const session = this.ensure(userKey);
    session.active = true;
    session.updatedAt = Date.now();
  }

  public stop(userKey: string): void {
    const session = this.sessions.get(userKey);
    if (session) {
      session.active = false;
      session.updatedAt = Date.now();
    }
  }

  public clear(userKey: string): void {
    const session = this.ensure(userKey);
    session.history = [];
    session.updatedAt = Date.now();
  }

  public isActive(userKey: string): boolean {
    const session = this.sessions.get(userKey);
    if (!session) return false;
    if (Date.now() - session.updatedAt > CHAT_TTL_MS) {
      this.sessions.delete(userKey);
      return false;
    }
    return session.active;
  }

  public getHistory(userKey: string): ChatTurnMessage[] {
    const session = this.sessions.get(userKey);
    if (!session || Date.now() - session.updatedAt > CHAT_TTL_MS) return [];
    return [...session.history];
  }

  public appendTurn(userKey: string, userText: string, assistantText: string): void {
    const session = this.ensure(userKey);
    const now = Date.now();
    session.history.push({ role: 'user', text: userText.slice(0, MAX_USER_PROMPT_CHARS), createdAt: now });
    session.history.push({ role: 'assistant', text: assistantText.slice(0, MAX_USER_PROMPT_CHARS), createdAt: now });
    if (session.history.length > MAX_HISTORY_TURNS * 2) {
      session.history.splice(0, session.history.length - MAX_HISTORY_TURNS * 2);
    }
    session.updatedAt = now;
  }

  private parseModelJsonResponse(
    userKey: string,
    cleanUserMessage: string,
    rawText: string
  ): AiChatResponse {
    let parsed: {
      reply?: unknown;
      action?: unknown;
      copy_format?: unknown;
      file?: {
        title?: unknown;
        format?: unknown;
        filename?: unknown;
        content?: unknown;
      };
    };
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const reply = rawText;
      this.appendTurn(userKey, cleanUserMessage, reply);
      return { reply, action: 'reply' };
    }

    const reply =
      typeof parsed.reply === 'string' && parsed.reply.trim()
        ? parsed.reply.trim()
        : 'تم تنفيذ طلبك.';
    const rawAction = typeof parsed.action === 'string' ? parsed.action : 'reply';

    if (rawAction === 'copy_bot_texts_to_file') {
      const copyFormat = normalizeFormat(
        typeof parsed.copy_format === 'string' ? parsed.copy_format : 'docx'
      );
      this.appendTurn(userKey, cleanUserMessage, reply);
      return { reply, action: 'copy_bot_texts_to_file', copyFormat };
    }

    if (rawAction === 'create_file' && parsed.file && typeof parsed.file.content === 'string') {
      const fmt = normalizeFormat(
        typeof parsed.file.format === 'string' ? parsed.file.format : 'docx'
      );
      const title =
        typeof parsed.file.title === 'string' && parsed.file.title.trim()
          ? parsed.file.title.trim().slice(0, 120)
          : 'ملف من المحادثة المباشرة';
      const content = parsed.file.content.slice(0, MAX_DOC_EXPORT_CHARS);
      const filename = buildSafeFileName(
        fmt,
        typeof parsed.file.filename === 'string' ? parsed.file.filename : undefined,
        title
      );
      this.appendTurn(userKey, cleanUserMessage, reply);
      return {
        reply,
        action: 'create_file',
        file: { title, format: fmt, filename, content },
      };
    }

    this.appendTurn(userKey, cleanUserMessage, reply);
    return { reply, action: 'reply' };
  }

  public async sendTurn(
    userKey: string,
    userMessage: string,
    capturedSnippets: Array<{ label: string; text: string }>
  ): Promise<AiChatResponse> {
    if (!isAiChatConfigured()) {
      throw new AiChatError(
        'خدمة المحادثة المباشرة غير مفعّلة بعد لأن GROQ_API_KEY و GEMINI_API_KEY غير مضبوطين في إعدادات الخادم (Render > Environment).',
        503
      );
    }
    const cleanUserMessage = userMessage.trim().slice(0, MAX_USER_PROMPT_CHARS);
    if (!cleanUserMessage) {
      throw new AiChatError('يرجى كتابة سؤالك أو طلبك أولاً.', 400);
    }

    const session = this.ensure(userKey);
    const historySummary = session.history
      .slice(-MAX_HISTORY_TURNS * 2)
      .map((m) => `${m.role === 'user' ? 'المستخدم' : 'المساعد'}: ${m.text.slice(0, 1200)}`)
      .join('\n');

    let snippetContext = '';
    if (capturedSnippets.length > 0) {
      let budget = MAX_CONTEXT_SNIPPET_CHARS;
      const lines: string[] = [];
      for (let i = 0; i < capturedSnippets.length && budget > 0; i += 1) {
        const s = capturedSnippets[i];
        const part = `[${i + 1}] ${s.label}: ${s.text.slice(0, Math.min(2000, budget))}`;
        lines.push(part);
        budget -= part.length;
      }
      snippetContext =
        `\n\n[النصوص الملتقطة حالياً في جلسة المستخدم داخل البوت — عددها ${capturedSnippets.length}]:\n` +
        lines.join('\n');
    } else {
      snippetContext = '\n\n[النصوص الملتقطة حالياً في جلسة المستخدم داخل البوت: لا توجد نصوص بعد]';
    }

    const fullPrompt =
      (historySummary ? `[سجل المحادثة السابقة]:\n${historySummary}\n\n` : '') +
      `[رسالة المستخدم الحالية]:\n${cleanUserMessage}` +
      snippetContext;

    // 1. Try Groq first when GROQ_API_KEY is configured (with automatic multi-key rotation)
    let groqError: unknown = null;
    if (getGroqApiKeys().length > 0) {
      try {
        const rawText = await callGroqWithFailover(fullPrompt);
        return this.parseModelJsonResponse(userKey, cleanUserMessage, rawText);
      } catch (err) {
        groqError = err;
        if (!getGeminiApiKey()) {
          throw err instanceof AiChatError ? err : mapGeminiError(err);
        }
      }
    }

    // 2. Fallback to Gemini Interactions API when available
    if (getGeminiApiKey()) {
      const client = getGeminiClient();
      const maxAttempts = 2;
      let lastError: unknown = groqError;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const interaction = await client.interactions.create({
            model: AI_CHAT_MODEL,
            system_instruction: AI_CHAT_SYSTEM_INSTRUCTION,
            input: fullPrompt,
            store: false,
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: AI_CHAT_RESPONSE_SCHEMA,
            },
          });

          const rawText = (interaction.output_text ?? '').trim();
          if (!rawText) {
            throw new AiChatError('لم يُعد النموذج أي رد. حاول إعادة صياغة سؤالك.', 502);
          }

          return this.parseModelJsonResponse(userKey, cleanUserMessage, rawText);
        } catch (err) {
          lastError = err;
          if (attempt < maxAttempts && isTransientError(err)) {
            await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
            continue;
          }
          throw mapGeminiError(err);
        }
      }
      throw mapGeminiError(lastError);
    }

    throw groqError instanceof AiChatError
      ? groqError
      : new AiChatError('تعذر الحصول على رد من المحادثة المباشرة حالياً.', 502);
  }
}

export const aiChat = new AiChatSessionManager();
