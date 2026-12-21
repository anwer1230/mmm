import { Bot, InlineKeyboard, InputFile, webhookCallback } from 'grammy';
import type { Context } from 'grammy';
import type { RequestHandler } from 'express';
import { CACHE_TTL_MS, mediaCache } from './cache.ts';
import { getPrivacyModeDefault } from './config.ts';
import {
  MAX_CONCURRENT_DOWNLOADS,
  MAX_PLAYLIST_ITEMS,
  TELEGRAM_MAX_UPLOAD_MB,
  downloadItemFile,
  extractUrl,
  formatDuration,
  getEngineInfo,
} from './extractor.ts';
import {
  MAX_OCR_FILE_BYTES,
  MAX_OCR_TELEGRAM_MESSAGES,
  OcrError,
  extractVerbatimTextFromBuffer,
  isOcrConfigured,
  resolveSupportedOcrMime,
  splitTextForTelegram,
} from './ocr.ts';
import type { OcrFileDescriptor } from './ocr.ts';
import { describeProxyFailureAr, getPrivacyRuntimeStatus, redactSecretsInText } from './proxy.ts';
import {
  parseSmartInput,
  sanitizeAndFixTitle,
} from './queryUtils.ts';
import { searchVideosSmart } from './search.ts';
import {
  UrlValidationError,
  deriveWebhookSecret,
  escapeHtml,
  isValidId,
  parseHttpUrlSyntax,
  timingSafeEqualStr,
} from './security.ts';
import type { BotRuntimeStatus, Quality, VideoItem } from './types.ts';

const TELEGRAM_PAGE_SIZE = 8;
const DEFAULT_BOT_USERNAME = 'Downloadanwer_bot';
const MAX_USER_PREFS = 5000;

class TelegramBotManager {
  private bot: Bot | null = null;
  private mode: 'polling' | 'webhook' | 'disabled' = 'disabled';
  private running = false;
  private webhookActive = false;
  private username = DEFAULT_BOT_USERNAME;
  private lastError: string | null = null;
  private webhookSecret: string | null = null;
  private handler: RequestHandler | null = null;
  private readonly userPreferTranslated = new Map<number, boolean>();
  private readonly userPrivacyMode = new Map<number, boolean>();

  private getPreferTranslated(userId?: number): boolean {
    if (!userId) return true;
    return this.userPreferTranslated.get(userId) ?? true;
  }

  private setPreferTranslated(userId: number, value: boolean): void {
    this.userPreferTranslated.set(userId, value);
    if (this.userPreferTranslated.size > MAX_USER_PREFS) {
      const oldest = this.userPreferTranslated.keys().next().value;
      if (oldest !== undefined) this.userPreferTranslated.delete(oldest);
    }
  }

  private getPrivacyMode(userId?: number): boolean {
    const def = getPrivacyModeDefault();
    if (!userId) return def;
    return this.userPrivacyMode.get(userId) ?? def;
  }

  private setPrivacyMode(userId: number, value: boolean): void {
    this.userPrivacyMode.set(userId, value);
    if (this.userPrivacyMode.size > MAX_USER_PREFS) {
      const oldest = this.userPrivacyMode.keys().next().value;
      if (oldest !== undefined) this.userPrivacyMode.delete(oldest);
    }
  }

  public getBaseUrl(): string | null {
    const raw =
      process.env.PUBLIC_BASE_URL?.trim() ||
      process.env.APP_URL?.trim() ||
      process.env.RENDER_EXTERNAL_URL?.trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      return parsed.toString().replace(/\/+$/, '');
    } catch {
      return null;
    }
  }

  private getToken(): string | null {
    const raw = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
    if (!raw || raw.includes('MY_') || raw.includes('ضع_التوكن')) return null;
    return raw;
  }

  public getStatus(): BotRuntimeStatus {
    const engines = getEngineInfo();
    const cacheStats = mediaCache.stats();
    return {
      configured: this.getToken() !== null,
      running: this.running,
      mode: this.mode,
      username: this.username,
      botLink: `https://t.me/${this.username}`,
      baseUrl: this.getBaseUrl(),
      webhookActive: this.webhookActive,
      lastError: this.lastError,
      engines: {
        ytdlpAvailable: engines.ytdlpAvailable,
        ytdlpVersion: engines.ytdlpVersion,
        ffmpegAvailable: engines.ffmpegAvailable,
        ocrConfigured: isOcrConfigured(),
      },
      limits: {
        telegramMaxUploadMb: TELEGRAM_MAX_UPLOAD_MB,
        maxPlaylistItems: MAX_PLAYLIST_ITEMS,
        cacheTtlMinutes: Math.round(CACHE_TTL_MS / 60_000),
        pageSizeTelegram: TELEGRAM_PAGE_SIZE,
        pageSizeWeb: 12,
      },
      stats: {
        cachedVideos: cacheStats.cachedVideos,
        cachedPlaylists: cacheStats.cachedPlaylists,
        activeDownloads: engines.activeDownloads,
        maxConcurrentDownloads: MAX_CONCURRENT_DOWNLOADS,
      },
      privacy: getPrivacyRuntimeStatus(),
    };
  }

  public getWebhookMiddleware(): RequestHandler {
    return (req, res, next) => {
      if (!this.handler || !this.webhookSecret || this.mode !== 'webhook') {
        res.status(404).json({ error: 'Webhook is not active.' });
        return;
      }
      const headerSecret = req.header('x-telegram-bot-api-secret-token') ?? '';
      if (!headerSecret || !timingSafeEqualStr(headerSecret, this.webhookSecret)) {
        res.status(403).json({ error: 'Forbidden.' });
        return;
      }
      return this.handler(req, res, next);
    };
  }

  public async start(): Promise<void> {
    const token = this.getToken();
    if (!token) {
      this.mode = 'disabled';
      this.running = false;
      this.lastError = null;
      return;
    }

    const bot = new Bot(token);
    this.registerHandlers(bot);

    bot.catch((err) => {
      console.error('[telegram-bot] handler error:', redactSecretsInText(err.message));
    });

    try {
      const me = await bot.api.getMe();
      if (me.username) this.username = me.username;
      this.bot = bot;
    } catch (err) {
      this.running = false;
      this.mode = 'disabled';
      this.lastError = 'تعذر التحقق من توكن البوت لدى تيليجرام. تأكد من صلاحية التوكن في الإعدادات السرية.';
      console.error('[telegram-bot] failed to initialize getMe:', redactSecretsInText(err instanceof Error ? err.message : 'unknown'));
      return;
    }

    const requestedMode = (process.env.TELEGRAM_MODE?.trim().toLowerCase() || 'polling') as string;
    const baseUrl = this.getBaseUrl();

    if (requestedMode === 'webhook' && baseUrl && baseUrl.startsWith('https://')) {
      try {
        this.webhookSecret = deriveWebhookSecret(token);
        this.handler = webhookCallback(bot, 'express', {
          secretToken: this.webhookSecret,
          timeoutMilliseconds: 25_000,
        }) as unknown as RequestHandler;

        await bot.api.setWebhook(`${baseUrl}/api/telegram/webhook`, {
          secret_token: this.webhookSecret,
          drop_pending_updates: false,
        });
        this.mode = 'webhook';
        this.webhookActive = true;
        this.running = true;
        this.lastError = null;
        console.log(`[telegram-bot] webhook registered for @${this.username}`);
        return;
      } catch (err) {
        this.webhookActive = false;
        this.lastError = 'تعذر تسجيل رابط Webhook؛ جاري التبديل إلى وضع Polling.';
        console.error('[telegram-bot] webhook setup failed:', redactSecretsInText(err instanceof Error ? err.message : 'unknown'));
      }
    }

    try {
      await bot.api.deleteWebhook({ drop_pending_updates: false }).catch(() => undefined);
      this.mode = 'polling';
      this.running = true;
      this.lastError = null;
      bot
        .start({
          onStart: () => {
            console.log(`[telegram-bot] polling started for @${this.username}`);
          },
        })
        .catch((err) => {
          this.running = false;
          this.lastError = 'توقف اتصال البوت (قد يكون يعمل على خادم آخر بنفس التوكن).';
          console.error('[telegram-bot] polling stopped:', redactSecretsInText(err instanceof Error ? err.message : 'unknown'));
        });
    } catch (err) {
      this.running = false;
      this.mode = 'disabled';
      this.lastError = 'تعذر تشغيل اتصال البوت.';
      console.error('[telegram-bot] start error:', redactSecretsInText(err instanceof Error ? err.message : 'unknown'));
    }
  }

  public async stop(): Promise<void> {
    if (this.bot && this.mode === 'polling') {
      await this.bot.stop().catch(() => undefined);
    }
    this.running = false;
  }

  private buildOpenUrlButton(kb: InlineKeyboard, label: string, url: string, isPrivate: boolean): void {
    if (isPrivate && url.startsWith('https://')) {
      kb.webApp(label, url);
    } else {
      kb.url(label, url);
    }
  }

  private buildWatchUrl(pathAndQuery: string, fallbackUrl: string, privacyEnabled?: boolean): string {
    const base = this.getBaseUrl();
    if (base && base.startsWith('https://')) {
      const sep = pathAndQuery.includes('?') ? '&' : '?';
      const suffix = privacyEnabled === false ? `${sep}privacy=0` : '';
      return `${base}${pathAndQuery}${suffix}`;
    }
    return fallbackUrl;
  }

  private buildVideoOptionsPayload(
    item: VideoItem,
    isPrivate: boolean,
    playlistCtx?: { playlistId: string; page: number },
    siteItem?: VideoItem | null,
    privacyEnabled = true
  ): { text: string; keyboard: InlineKeyboard } {
    const watchUrl = this.buildWatchUrl(`/watch?id=${encodeURIComponent(item.id)}`, item.streamUrl || item.url, privacyEnabled);
    const kb = new InlineKeyboard();
    const backSuffix = playlistCtx ? `|${playlistCtx.playlistId}|${playlistCtx.page}` : '';

    if (item.isVideo) {
      this.buildOpenUrlButton(kb, 'مشاهدة (بث مباشر)', watchUrl, isPrivate);
      kb.text('تحميل', `dlm|${item.id}${backSuffix}`);
      if (siteItem && siteItem.id !== item.id) {
        const siteWatch = this.buildWatchUrl(`/watch?id=${encodeURIComponent(siteItem.id)}`, siteItem.url, privacyEnabled);
        kb.row();
        this.buildOpenUrlButton(kb, 'فتح وتصفح الموقع بالكامل', siteWatch, isPrivate);
      }
    } else {
      this.buildOpenUrlButton(kb, 'فتح وتصفح الموقع بالكامل', watchUrl, isPrivate);
      if (isPrivate && item.url.startsWith('https://')) {
        kb.row().url('فتح مباشر في المتصفح الخارجي', item.url);
      }
      kb.row().text('محاولة تحميل كفيديو', `dlm|${item.id}${backSuffix}`);
    }

    if (playlistCtx) {
      kb.row().text('العودة إلى القائمة', `pl|${playlistCtx.playlistId}|${playlistCtx.page}`);
    }

    const duration = formatDuration(item.durationSec);
    const metaParts: string[] = [];
    if (item.translated) metaParts.push('مترجم');
    metaParts.push(item.publisher || item.host);
    if (duration) metaParts.push(duration);
    const metaLine = `\n<code>${escapeHtml(metaParts.join(' · '))}</code>`;

    const privacy = getPrivacyRuntimeStatus();
    const routeHint =
      privacy.proxyConfigured && privacy.healthyProxyCount > 0
        ? 'وسيط الخادم + البروكسي الصادر'
        : 'وسيط الخادم';
    const promptLine = item.isVideo
      ? `اختر <b>مشاهدة</b> للبث عبر ${routeHint} أو <b>تحميل</b> (جودة متوسطة أو عالية فقط):`
      : item.embedBlocked
        ? 'هذا الموقع يمنع العرض داخل إطار مضمّن، لذا يمكنك فتحه مباشرة عبر زر <b>فتح مباشر في المتصفح الخارجي</b> أدناه.'
        : 'الموقع جاهز للفتح. <i>ملاحظة: البحث والتحميل وبث الفيديو تمر عبر الخادم، أما تصفح الصفحة الكاملة فيتم من اتصال جهازك.</i>';

    return {
      text: `<b>${escapeHtml(item.title.slice(0, 180))}</b>${metaLine}\n\n${promptLine}`,
      keyboard: kb,
    };
  }

  private buildPlaylistPayload(
    playlistId: string,
    page: number,
    isPrivate: boolean,
    parentBack?: { playlistId: string; page: number }
  ): { text: string; keyboard: InlineKeyboard } | null {
    const playlist = mediaCache.getPlaylist(playlistId);
    if (!playlist) return null;
    const items = mediaCache.getPlaylistItems(playlist);
    const isSearch = Boolean(playlist.searchMeta);

    const kb = new InlineKeyboard();
    const siteItem = playlist.siteItemId ? mediaCache.getVideo(playlist.siteItemId) : null;

    // When opening a website, always provide direct full-site browsing button first
    if (!isSearch && siteItem) {
      const siteWatch = this.buildWatchUrl(`/watch?id=${encodeURIComponent(siteItem.id)}`, siteItem.url);
      this.buildOpenUrlButton(kb, 'فتح وتصفح الموقع بالكامل', siteWatch, isPrivate);
      kb.row();
    }

    const totalPages = Math.max(1, Math.ceil(items.length / TELEGRAM_PAGE_SIZE));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const start = safePage * TELEGRAM_PAGE_SIZE;
    const slice = items.slice(start, start + TELEGRAM_PAGE_SIZE);

    slice.forEach((item, idx) => {
      const globalNum = start + idx + 1;
      const badge = item.translated ? 'مترجم' : item.isVideo ? 'فيديو' : 'موقع';
      const sourcePrefix = isSearch && (item.publisher || item.host) ? `[${(item.publisher || item.host).slice(0, 14)}] ` : '';
      const dur = formatDuration(item.durationSec);
      const durSuffix = dur ? ` (${dur})` : '';
      const prefix = `${globalNum}. ${badge} | ${sourcePrefix}`;
      const maxTitleLen = Math.max(14, 52 - prefix.length - durSuffix.length);
      const shortTitle = item.title.length > maxTitleLen ? `${item.title.slice(0, maxTitleLen - 1)}…` : item.title;
      kb.text(`${prefix}${shortTitle}${durSuffix}`, `sel|${item.id}|${playlist.id}|${safePage}`).row();
    });

    if (totalPages > 1) {
      if (safePage > 0) kb.text('السابق', `pl|${playlist.id}|${safePage - 1}`);
      kb.text(`${safePage + 1} / ${totalPages}`, 'noop');
      if (safePage < totalPages - 1) kb.text('التالي', `pl|${playlist.id}|${safePage + 1}`);
      kb.row();
    }

    if (isSearch && playlist.searchMeta) {
      const toggleLabel = playlist.searchMeta.preferTranslated
        ? 'أولوية المترجم: مفعّلة'
        : 'أولوية المترجم: متوقفة';
      kb.text(toggleLabel, `tr|${playlist.id}`).row();

      if (siteItem) {
        const siteWatch = this.buildWatchUrl(`/watch?id=${encodeURIComponent(siteItem.id)}`, siteItem.url);
        this.buildOpenUrlButton(kb, `فتح الموقع (${playlist.searchMeta.siteDomain})`, siteWatch, isPrivate);
        kb.row();
      }
    }

    const base = this.getBaseUrl();
    if (base && base.startsWith('https://') && items.length > 0) {
      this.buildOpenUrlButton(kb, 'فتح القائمة في المتصفح', `${base}/watch?list=${encodeURIComponent(playlist.id)}`, isPrivate);
      kb.row();
    }

    if (parentBack) {
      kb.text('العودة إلى نتائج البحث', `pl|${parentBack.playlistId}|${parentBack.page}`);
    }

    const warningLine = playlist.warning ? `\n\n<i>ملاحظة: ${escapeHtml(playlist.warning)}</i>` : '';
    let text: string;
    if (isSearch && playlist.searchMeta) {
      const { fixedQuery, siteDomain, preferTranslated } = playlist.searchMeta;
      const scopeLine = siteDomain
        ? `نطاق البحث: <code>${escapeHtml(siteDomain)}</code>`
        : 'نطاق البحث: <b>جميع المواقع والمنصات</b>';
      const orderNote = preferTranslated ? 'الأولوية للنسخ المترجمة' : 'ترتيب عام';
      if (items.length === 0) {
        text =
          `الاسم بعد التنقية والإصلاح: <b>${escapeHtml(fixedQuery)}</b>\n` +
          `${scopeLine}\n\nلم يتم العثور على نتائج مطابقة.${warningLine}`;
      } else {
        text =
          `الاسم بعد التنقية والإصلاح: <b>${escapeHtml(fixedQuery)}</b>\n` +
          `${scopeLine} · ${orderNote}\n` +
          `تم العثور على <b>${items.length}</b> نتيجة (صفحة ${safePage + 1} من ${totalPages}).\n` +
          `اختر أي نتيجة لفتحها وعرض خيارات المشاهدة أو التحميل:${warningLine}`;
      }
    } else {
      const videoCount = items.filter((it) => it.isVideo).length;
      const countLabel = videoCount === items.length ? `<b>${items.length}</b> فيديو` : `<b>${items.length}</b> عنصر`;
      text =
        `<b>${escapeHtml(playlist.title.slice(0, 160))}</b>\n` +
        `تم فتح الموقع واستخراج ${countLabel} (صفحة ${safePage + 1} من ${totalPages}).\n` +
        `تصفح الموقع بالكامل أو اضغط على أي عنصر لفتحه والمشاهدة أو التحميل:${warningLine}`;
    }

    return { text, keyboard: kb };
  }

  private async safeEditHtml(
    ctx: Context,
    chatId: number,
    messageId: number,
    text: string,
    keyboard?: InlineKeyboard
  ): Promise<void> {
    try {
      await ctx.api.editMessageText(chatId, messageId, text, {
        parse_mode: 'HTML',
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.includes('message is not modified')) {
        await ctx.api
          .sendMessage(chatId, text, {
            parse_mode: 'HTML',
            reply_markup: keyboard,
            link_preview_options: { is_disabled: true },
          })
          .catch(() => undefined);
      }
    }
  }

  private async openAndExtractIntoMessage(
    ctx: Context,
    chatId: number,
    messageId: number,
    rawUrl: string,
    isPrivate: boolean,
    parentBack?: { playlistId: string; page: number }
  ): Promise<void> {
    try {
      parseHttpUrlSyntax(rawUrl);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'الرابط غير صالح.';
      await this.safeEditHtml(ctx, chatId, messageId, escapeHtml(message));
      return;
    }

    try {
      const result = await extractUrl(rawUrl);

      if (result.kind === 'playlist' && result.playlist) {
        const payload = this.buildPlaylistPayload(result.playlist.id, 0, isPrivate, parentBack);
        if (payload) {
          await this.safeEditHtml(ctx, chatId, messageId, payload.text, payload.keyboard);
          return;
        }
      }

      if (result.item) {
        const cached = mediaCache.getVideo(result.item.id);
        const siteItem = result.siteItem ? mediaCache.getVideo(result.siteItem.id) : null;
        if (cached) {
          const payload = this.buildVideoOptionsPayload(
            cached,
            isPrivate,
            parentBack,
            siteItem,
            this.getPrivacyMode(ctx.from?.id)
          );
          await this.safeEditHtml(ctx, chatId, messageId, payload.text, payload.keyboard);
          return;
        }
      }

      await this.safeEditHtml(ctx, chatId, messageId, 'لم يتمكن البوت من استخراج محتوى من هذا الرابط.');
    } catch (err) {
      if (err instanceof UrlValidationError && err.statusCode === 400) {
        await this.safeEditHtml(ctx, chatId, messageId, escapeHtml(err.message));
        return;
      }
      const kb = new InlineKeyboard();
      if (rawUrl.startsWith('https://') || rawUrl.startsWith('http://')) {
        kb.url('فتح الرابط مباشرة في المتصفح', rawUrl);
      }
      if (parentBack) {
        kb.row().text('العودة إلى القائمة', `pl|${parentBack.playlistId}|${parentBack.page}`);
      }
      const reason =
        err instanceof UrlValidationError
          ? `${err.message}\nيمكنك محاولة فتحه مباشرة في المتصفح:`
          : 'تعذر فحص هذا الرابط تلقائياً. يمكنك فتحه مباشرة في المتصفح:';
      await this.safeEditHtml(ctx, chatId, messageId, escapeHtml(reason), kb);
    }
  }

  private async downloadTelegramFileBuffer(
    ctx: Context,
    fileId: string,
    reportedSize?: number
  ): Promise<Buffer> {
    if (reportedSize && reportedSize > MAX_OCR_FILE_BYTES) {
      throw new OcrError(
        `حجم الملف (${(reportedSize / (1024 * 1024)).toFixed(1)} MB) يتجاوز الحد المسموح (${Math.round(MAX_OCR_FILE_BYTES / (1024 * 1024))} MB).`,
        413
      );
    }

    const token = this.getToken();
    if (!token) {
      throw new OcrError('توكن البوت غير مضبوط.', 500);
    }

    const fileInfo = await ctx.api.getFile(fileId);
    const rawPath = (fileInfo.file_path ?? '').trim();
    if (
      !rawPath ||
      rawPath.startsWith('/') ||
      rawPath.includes('\\') ||
      rawPath.includes('..') ||
      rawPath.includes('?') ||
      rawPath.includes('#')
    ) {
      throw new OcrError('تعذر التحقق من مسار الملف في تيليجرام.', 400);
    }

    if (fileInfo.file_size && fileInfo.file_size > MAX_OCR_FILE_BYTES) {
      throw new OcrError(
        `حجم الملف يتجاوز الحد المسموح (${Math.round(MAX_OCR_FILE_BYTES / (1024 * 1024))} MB).`,
        413
      );
    }

    const encodedPath = rawPath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const fileUrl = `https://api.telegram.org/file/bot${token}/${encodedPath}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let response: Response;
    try {
      response = await globalThis.fetch(fileUrl, {
        method: 'GET',
        signal: controller.signal,
        redirect: 'error',
      });
    } catch {
      throw new OcrError('تعذر تنزيل الملف من خوادم تيليجرام. يرجى إعادة المحاولة.', 502);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new OcrError('تعذر تنزيل الملف من تيليجرام (قد يكون حجمه أكبر من حد البوت).', 502);
    }

    const contentLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_OCR_FILE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new OcrError(
        `حجم الملف يتجاوز الحد المسموح (${Math.round(MAX_OCR_FILE_BYTES / (1024 * 1024))} MB).`,
        413
      );
    }

    if (!response.body) {
      throw new OcrError('الملف المستلم من تيليجرام فارغ.', 400);
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_OCR_FILE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new OcrError(
            `حجم الملف يتجاوز الحد المسموح (${Math.round(MAX_OCR_FILE_BYTES / (1024 * 1024))} MB).`,
            413
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    return Buffer.concat(chunks, totalBytes);
  }

  private async sendPlainTextWithRetry(
    ctx: Context,
    chatId: number,
    text: string,
    replyToMessageId?: number
  ): Promise<void> {
    const send = () =>
      ctx.api.sendMessage(chatId, text, {
        link_preview_options: { is_disabled: true },
        reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
      });

    try {
      await send();
    } catch (err) {
      const retryAfter =
        err &&
        typeof err === 'object' &&
        'parameters' in err &&
        typeof (err as { parameters?: { retry_after?: number } }).parameters?.retry_after === 'number'
          ? (err as { parameters: { retry_after: number } }).parameters.retry_after
          : 0;
      if (retryAfter > 0 && retryAfter <= 15) {
        await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000 + 200));
        await send();
        return;
      }
      throw err;
    }
  }

  private buildSafeTxtFilename(originalName?: string): string {
    const base = (originalName ?? 'document')
      .replace(/\.[^.]+$/, '')
      .replace(/[^\p{L}\p{N}_-]+/gu, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60);
    return `${base || 'extracted'}_text.txt`;
  }

  private async handleOcrExtraction(
    ctx: Context,
    params: {
      fileId: string;
      fileSize?: number;
      fileName?: string;
      descriptor: OcrFileDescriptor;
      kindLabel: string;
    }
  ): Promise<void> {
    const chatId = ctx.chat?.id;
    const replyToId = ctx.message?.message_id;
    if (!chatId) return;

    if (!isOcrConfigured()) {
      await ctx.reply(
        'ميزة استخراج النص غير مفعّلة حالياً لأن مفتاح GEMINI_API_KEY غير مضبوط في إعدادات الخادم.'
      );
      return;
    }

    const status = await ctx.reply(
      `جاري قراءة ${params.kindLabel} واستخراج كل المحتوى النصي كاملاً كما هو...`,
      replyToId ? { reply_parameters: { message_id: replyToId } } : undefined
    );

    try {
      const buffer = await this.downloadTelegramFileBuffer(ctx, params.fileId, params.fileSize);
      const extractedText = await extractVerbatimTextFromBuffer(buffer, params.descriptor);

      if (!extractedText) {
        await this.safeEditHtml(
          ctx,
          status.chat.id,
          status.message_id,
          'لم يتم العثور على أي نص واضح داخل هذا الملف.'
        );
        return;
      }

      const chunks = splitTextForTelegram(extractedText);
      const charCount = extractedText.length;

      // Single message — display verbatim in plain text with zero formatting loss
      if (chunks.length === 1) {
        const header = 'النص المستخرج كاملاً كما هو:\n\n';
        if (header.length + chunks[0].length <= 4090) {
          await ctx.api
            .editMessageText(status.chat.id, status.message_id, `${header}${chunks[0]}`, {
              link_preview_options: { is_disabled: true },
            })
            .catch(async () => {
              await this.sendPlainTextWithRetry(ctx, chatId, `${header}${chunks[0]}`, replyToId);
            });
        } else {
          await ctx.api
            .editMessageText(status.chat.id, status.message_id, `تم استخراج النص كاملاً (${charCount} حرفاً):`)
            .catch(() => undefined);
          await this.sendPlainTextWithRetry(ctx, chatId, chunks[0], replyToId);
        }
        return;
      }

      // Multi-part text (long PDF or dense document)
      const willTruncateChat = chunks.length > MAX_OCR_TELEGRAM_MESSAGES;
      const sendCount = Math.min(chunks.length, MAX_OCR_TELEGRAM_MESSAGES);
      const summaryLine = willTruncateChat
        ? `تم استخراج النص كاملاً (${charCount} حرفاً · ${chunks.length} أجزاء).\nسأعرض أول ${sendCount} أجزاء هنا وأرفق لك ملفاً نصياً يحتوي على النص الكامل بالكامل:`
        : `تم استخراج النص كاملاً (${charCount} حرفاً · ${chunks.length} أجزاء):`;

      await ctx.api
        .editMessageText(status.chat.id, status.message_id, summaryLine, {
          link_preview_options: { is_disabled: true },
        })
        .catch(() => undefined);

      for (let i = 0; i < sendCount; i++) {
        await this.sendPlainTextWithRetry(ctx, chatId, chunks[i], i === 0 ? replyToId : undefined);
        if (i + 1 < sendCount) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }

      if (chunks.length > 2 || willTruncateChat) {
        const txtFilename = this.buildSafeTxtFilename(params.fileName);
        await ctx.api
          .sendDocument(chatId, new InputFile(Buffer.from(extractedText, 'utf8'), txtFilename), {
            caption: `الملف النصي الكامل (${charCount} حرفاً)`,
            reply_parameters: replyToId ? { message_id: replyToId } : undefined,
          })
          .catch(() => undefined);
      }
    } catch (err) {
      const msg =
        err instanceof OcrError
          ? err.message
          : 'تعذر استخراج النص من هذا الملف حالياً. يرجى المحاولة مرة أخرى.';
      await this.safeEditHtml(ctx, status.chat.id, status.message_id, escapeHtml(msg));
    }
  }

  private registerHandlers(bot: Bot): void {
    const welcomeText =
      '<b>أهلاً بك في المتصفح ومحمل الفيديو الشامل</b>\n\n' +
      '• <b>اكتب اسم أي مقطع أو فيلم:</b> مثل <code>فلم انسبشن مترجمم</code> — سأصحح الاسم تلقائياً وأبحث في <b>جميع المواقع والمنصات</b> مع إعطاء الأولوية للنسخ <b>المترجمة</b>.\n' +
      '• <b>ابحث داخل موقع محدد:</b>\n' +
      '  <code>site:youtube.com شرح بايثون</code>\n' +
      '  <code>شرح بايثون | youtube.com</code>\n' +
      '  أو أرسل رابط الموقع متبوعاً بكلمة البحث.\n' +
      '• <b>أرسل عنوان موقع أو رابط:</b> مثل <code>vimeo.com</code> أو رابطاً كاملاً — سأفتحه لك مباشرة وأستخرج كل الفيديوهات بداخله للمشاهدة أو التحميل.\n' +
      '• <b>جودات التحميل:</b> متوسطة (480p) أو عالية (1080p) فقط.\n' +
      '• <b>استخراج النص من الصور وPDF:</b> أرسل أي صورة أو ملف PDF وسأستخرج لك كل محتواه النصي كاملاً كما هو داخل البوت.\n' +
      '• <b>الأوامر:</b> /translated لتبديل أولوية المترجم · /privacy لعرض أو تبديل وضع الخصوصية والوسيط.';

    bot.command(['start', 'help'], async (ctx) => {
      await ctx.reply(welcomeText, { parse_mode: 'HTML' });
    });

    bot.command('privacy', async (ctx) => {
      const userId = ctx.from?.id;
      if (!userId) return;
      const arg = (ctx.match || '').trim().toLowerCase();
      let enabled = this.getPrivacyMode(userId);
      if (arg === 'on' || arg === '1' || arg === 'تفعيل') {
        enabled = true;
        this.setPrivacyMode(userId, true);
      } else if (arg === 'off' || arg === '0' || arg === 'ايقاف' || arg === 'إيقاف') {
        enabled = false;
        this.setPrivacyMode(userId, false);
      }
      const status = getPrivacyRuntimeStatus();
      const proxyLine = status.proxyConfigured
        ? `البروكسي الصادر: <b>${status.healthyProxyCount}/${status.proxyCount} جاهز</b> (${escapeHtml(status.proxyProtocols.join(', ').toUpperCase())})`
        : 'البروكسي الصادر: <b>غير مضبوط</b> (تمر الطلبات عبر IP الخادم نفسه)';
      const strictLine = status.proxyStrict
        ? 'عند تعطل البروكسي: <b>توقف صارم (PROXY_STRICT=true)</b>'
        : 'عند تعطل البروكسي: <b>رجوع تلقائي لاتصال الخادم المباشر</b>';
      const warnParts: string[] = [];
      if (status.proxyConfigWarning) warnParts.push(`• ${status.proxyConfigWarning}`);
      if (status.lastFailureReason) {
        warnParts.push(`• آخر حالة فشل للبروكسي: ${describeProxyFailureAr(status.lastFailureReason as never)}`);
      }
      const warnBlock = warnParts.length ? `\n\n<i>تنبيه:\n${escapeHtml(warnParts.join('\n'))}</i>` : '';
      await ctx.reply(
        `<b>حالة الخصوصية والوسيط</b>\n\n` +
          `• وضع الخصوصية الافتراضي: <b>${enabled ? 'مفعّل' : 'متوقف'}</b>\n` +
          `• ${proxyLine}\n` +
          `• ${strictLine}\n` +
          `• حماية الرجوع المباشر من جهازك: <b>${status.allowDirectFallback ? 'مسموح' : 'يطلب تأكيدك أولاً'}</b>` +
          `${warnBlock}\n\n` +
          `تمر عمليات البحث والفحص والتحميل وبث الفيديو والصور المصغّرة تلقائياً عبر الخادم لإخفاء عنوان IP جهازك.`,
        { parse_mode: 'HTML' }
      );
    });

    bot.command('translated', async (ctx) => {
      const userId = ctx.from?.id;
      if (!userId) return;
      const next = !this.getPreferTranslated(userId);
      this.setPreferTranslated(userId, next);
      await ctx.reply(
        next
          ? 'تم <b>تفعيل</b> أولوية النسخ المترجمة تلقائياً في نتائج البحث.'
          : 'تم <b>إيقاف</b> أولوية النسخ المترجمة (سيتم عرض النتائج بترتيب عام).',
        { parse_mode: 'HTML' }
      );
    });

    bot.on('message:text', async (ctx) => {
      const rawText = ctx.message.text.trim();
      if (!rawText) return;

      const isPrivate = ctx.chat.type === 'private';
      const preferTranslated = this.getPreferTranslated(ctx.from?.id);
      const parsed = parseSmartInput(rawText);

      // 1. Direct URL or bare website domain (e.g. example.com or https://example.com)
      if (parsed.kind === 'url') {
        const status = await ctx.reply('جاري فتح الموقع واستخراج كل ما فيه...');
        await this.openAndExtractIntoMessage(ctx, status.chat.id, status.message_id, parsed.url, isPrivate);
        return;
      }

      // 2. Site-scoped search (site:domain query | query | domain | url query)
      if (parsed.kind === 'site-search') {
        const preview = sanitizeAndFixTitle(parsed.query) || parsed.query;
        const status = await ctx.reply(
          `جاري البحث داخل <code>${escapeHtml(parsed.siteDomain)}</code> عن: <b>${escapeHtml(preview)}</b>${
            preferTranslated ? ' (مع إعطاء الأولوية للمترجم)' : ''
          }...`,
          { parse_mode: 'HTML' }
        );
        try {
          const searchRes = await searchVideosSmart({
            query: parsed.query,
            siteDomain: parsed.siteDomain,
            sourceUrl: parsed.sourceUrl,
            preferTranslated,
          });
          if (searchRes.playlist) {
            const payload = this.buildPlaylistPayload(searchRes.playlist.id, 0, isPrivate);
            if (payload) {
              await this.safeEditHtml(ctx, status.chat.id, status.message_id, payload.text, payload.keyboard);
              return;
            }
          }
          await this.safeEditHtml(
            ctx,
            status.chat.id,
            status.message_id,
            `لم يتم العثور على نتائج مطابقة لـ: <b>${escapeHtml(preview)}</b> داخل <code>${escapeHtml(parsed.siteDomain)}</code>.`
          );
        } catch (err) {
          const message = err instanceof UrlValidationError ? err.message : 'تعذر تنفيذ البحث داخل هذا الموقع.';
          await this.safeEditHtml(ctx, status.chat.id, status.message_id, escapeHtml(message));
        }
        return;
      }

      // 3. Plain-text smart search across all websites
      const preview = sanitizeAndFixTitle(parsed.query) || parsed.query;
      const status = await ctx.reply(
        `جاري تنقية الاسم والبحث في كل المواقع كافة عن: <b>${escapeHtml(preview)}</b>${
          preferTranslated ? ' (الأولوية للنسخ المترجمة)' : ''
        }...`,
        { parse_mode: 'HTML' }
      );
      try {
        const searchRes = await searchVideosSmart({
          query: parsed.query,
          preferTranslated,
        });
        if (searchRes.playlist) {
          const payload = this.buildPlaylistPayload(searchRes.playlist.id, 0, isPrivate);
          if (payload) {
            await this.safeEditHtml(ctx, status.chat.id, status.message_id, payload.text, payload.keyboard);
            return;
          }
        }
        await this.safeEditHtml(
          ctx,
          status.chat.id,
          status.message_id,
          `لم يتم العثور على نتائج لـ: <b>${escapeHtml(preview)}</b>.`
        );
      } catch {
        await this.safeEditHtml(ctx, status.chat.id, status.message_id, 'حدث خطأ أثناء البحث. يرجى المحاولة مرة أخرى.');
      }
    });

    // Extract full verbatim text from any photo sent to the bot
    bot.on('message:photo', async (ctx) => {
      const photos = ctx.message.photo;
      if (!photos || photos.length === 0) return;
      const largest = photos[photos.length - 1];
      await this.handleOcrExtraction(ctx, {
        fileId: largest.file_id,
        fileSize: largest.file_size,
        fileName: 'photo.jpg',
        descriptor: { kind: 'image', mimeType: 'image/jpeg' },
        kindLabel: 'الصورة',
      });
    });

    // Extract full verbatim text from PDF or image documents sent to the bot
    bot.on('message:document', async (ctx) => {
      const doc = ctx.message.document;
      if (!doc) return;
      const descriptor = resolveSupportedOcrMime(doc.mime_type, doc.file_name);
      if (!descriptor) {
        await ctx.reply(
          'لاستخراج النص، يرجى إرسال صورة (JPG / PNG / WebP / GIF / BMP / TIFF / HEIC) أو ملف PDF فقط.'
        );
        return;
      }
      await this.handleOcrExtraction(ctx, {
        fileId: doc.file_id,
        fileSize: doc.file_size,
        fileName: doc.file_name,
        descriptor,
        kindLabel: descriptor.kind === 'document' ? 'ملف PDF' : 'الصورة',
      });
    });

    bot.on('callback_query:data', async (ctx) => {
      const data = ctx.callbackQuery.data;
      if (data === 'noop') {
        await ctx.answerCallbackQuery();
        return;
      }

      const parts = data.split('|');
      const action = parts[0];
      const msg = ctx.callbackQuery.message;
      const isPrivate = ctx.chat?.type === 'private';

      if (!msg) {
        await ctx.answerCallbackQuery({ text: 'تعذر تحديث هذه الرسالة.' });
        return;
      }

      await ctx.answerCallbackQuery();

      // Toggle preferTranslated on an active search list: tr|<playlistId>
      if (action === 'tr') {
        const playlistId = parts[1];
        if (!isValidId(playlistId)) return;
        const playlist = mediaCache.getPlaylist(playlistId);
        if (!playlist || !playlist.searchMeta) {
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, 'انتهت صلاحية الجلسة، يرجى إعادة البحث.');
          return;
        }
        const nextPref = !playlist.searchMeta.preferTranslated;
        playlist.searchMeta.preferTranslated = nextPref;
        if (ctx.from?.id) this.setPreferTranslated(ctx.from.id, nextPref);

        // Re-sort cached items immediately
        const items = mediaCache.getPlaylistItems(playlist);
        items.sort((a, b) => {
          if (nextPref && Boolean(a.translated) !== Boolean(b.translated)) {
            return a.translated ? -1 : 1;
          }
          if (a.isVideo !== b.isVideo) {
            return a.isVideo ? -1 : 1;
          }
          return (a.playlistIndex ?? 0) - (b.playlistIndex ?? 0);
        });
        playlist.itemIds = items.map((it) => it.id);

        const payload = this.buildPlaylistPayload(playlist.id, 0, isPrivate);
        if (payload) {
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
        }
        return;
      }

      // Playlist pagination: pl|<playlistId>|<page>
      if (action === 'pl') {
        const playlistId = parts[1];
        const page = Number.parseInt(parts[2] ?? '0', 10);
        if (!isValidId(playlistId) || !Number.isFinite(page)) return;
        const payload = this.buildPlaylistPayload(playlistId, page, isPrivate);
        if (!payload) {
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, 'انتهت صلاحية الجلسة، يرجى إعادة البحث أو إرسال الرابط.');
          return;
        }
        await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
        return;
      }

      // Select item: sel|<itemId>[|<playlistId>|<page>]
      if (action === 'sel') {
        const itemId = parts[1];
        if (!isValidId(itemId)) return;
        const item = mediaCache.getVideo(itemId);
        if (!item) {
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, 'انتهت صلاحية الجلسة، يرجى إعادة البحث أو إرسال الرابط.');
          return;
        }
        const playlistCtx =
          isValidId(parts[2]) && parts[3] !== undefined
            ? { playlistId: parts[2], page: Number.parseInt(parts[3], 10) || 0 }
            : undefined;

        // If the selected search/website item is a webpage link, open and extract all videos inside it automatically
        if (!item.isVideo && (item.method === 'search-all' || item.method === 'search-site' || item.method === 'html-scrape')) {
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, 'جاري فتح الصفحة وفحص الفيديوهات بداخلها...');
          await this.openAndExtractIntoMessage(ctx, msg.chat.id, msg.message_id, item.url, isPrivate, playlistCtx);
          return;
        }

        const payload = this.buildVideoOptionsPayload(
          item,
          isPrivate,
          playlistCtx,
          null,
          this.getPrivacyMode(ctx.from?.id)
        );
        await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
        return;
      }

      // Download quality menu (STRICTLY 2 options only): dlm|<itemId>[|<playlistId>|<page>]
      if (action === 'dlm') {
        const itemId = parts[1];
        if (!isValidId(itemId)) return;
        const item = mediaCache.getVideo(itemId);
        if (!item) {
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, 'انتهت صلاحية الجلسة، يرجى إعادة إرسال الرابط.');
          return;
        }
        const backSuffix = isValidId(parts[2]) && parts[3] !== undefined ? `|${parts[2]}|${parts[3]}` : '';
        const kb = new InlineKeyboard()
          .text('جودة متوسطة (480p)', `dl|m|${item.id}${backSuffix}`)
          .text('جودة عالية (1080p)', `dl|h|${item.id}${backSuffix}`)
          .row()
          .text('رجوع', `sel|${item.id}${backSuffix}`);

        await this.safeEditHtml(
          ctx,
          msg.chat.id,
          msg.message_id,
          `<b>تحميل:</b> ${escapeHtml(item.title.slice(0, 160))}\n\nاختر الجودة المطلوبة (متوسطة أو عالية فقط):`,
          kb
        );
        return;
      }

      // Execute download: dl|<m|h>|<itemId>[|<playlistId>|<page>]
      if (action === 'dl') {
        const qCode = parts[1];
        const itemId = parts[2];
        if ((qCode !== 'm' && qCode !== 'h') || !isValidId(itemId)) return;
        const quality: Quality = qCode === 'm' ? 'medium' : 'high';
        const qLabel = quality === 'medium' ? 'المتوسطة (480p)' : 'العالية (1080p)';

        const item = mediaCache.getVideo(itemId);
        if (!item) {
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, 'انتهت صلاحية الجلسة، يرجى إعادة إرسال الرابط.');
          return;
        }
        const backSuffix = isValidId(parts[3]) && parts[4] !== undefined ? `|${parts[3]}|${parts[4]}` : '';

        await this.safeEditHtml(
          ctx,
          msg.chat.id,
          msg.message_id,
          `جاري التحميل بالجودة <b>${qLabel}</b>…\n<code>${escapeHtml(item.title.slice(0, 100))}</code>`
        );

        let downloaded: Awaited<ReturnType<typeof downloadItemFile>> | null = null;
        try {
          downloaded = await downloadItemFile(item, quality, { forTelegram: true });
          const sizeMb = downloaded.fileSizeBytes / (1024 * 1024);

          if (sizeMb > TELEGRAM_MAX_UPLOAD_MB) {
            const kb = new InlineKeyboard();
            const base = this.getBaseUrl();
            if (base && base.startsWith('https://')) {
              const privacySuffix = this.getPrivacyMode(ctx.from?.id) ? '' : '&privacy=0';
              kb.url(
                'تحميل عبر المتصفح',
                `${base}/api/download/${encodeURIComponent(item.id)}?quality=${quality}`
              ).row();
              this.buildOpenUrlButton(
                kb,
                'مشاهدة (بث مباشر)',
                `${base}/watch?id=${encodeURIComponent(item.id)}${privacySuffix}`,
                isPrivate
              );
            }
            if (quality === 'high') {
              kb.row().text('تجربة الجودة المتوسطة', `dl|m|${item.id}${backSuffix}`);
            }
            kb.row().text('رجوع', `sel|${item.id}${backSuffix}`);

            await this.safeEditHtml(
              ctx,
              msg.chat.id,
              msg.message_id,
              `حجم الملف (<b>${sizeMb.toFixed(1)} MB</b>) يتجاوز حد الرفع للبوت في تيليجرام (50 MB).\n` +
                `يمكنك تحميله مباشرة عبر المتصفح أو اختيار الجودة المتوسطة أو مشاهدته مباشرة.`,
              kb
            );
            return;
          }

          await ctx.api.sendVideo(msg.chat.id, new InputFile(downloaded.filePath, downloaded.filename), {
            caption: `<b>${escapeHtml(item.title.slice(0, 180))}</b>\nالجودة: ${qLabel} · ${sizeMb.toFixed(1)} MB`,
            parse_mode: 'HTML',
            supports_streaming: true,
          });
          await ctx.api.deleteMessage(msg.chat.id, msg.message_id).catch(() => undefined);
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'تعذر التحميل المباشر لهذا الرابط.';
          const kb = new InlineKeyboard();
          const watchUrl = this.buildWatchUrl(`/watch?id=${encodeURIComponent(item.id)}`, item.url);
          this.buildOpenUrlButton(kb, 'مشاهدة (بث مباشر)', watchUrl, isPrivate);
          if (quality === 'high') {
            kb.text('جودة متوسطة', `dl|m|${item.id}${backSuffix}`);
          }
          kb.row().text('رجوع', `sel|${item.id}${backSuffix}`);

          await this.safeEditHtml(
            ctx,
            msg.chat.id,
            msg.message_id,
            `تعذر التحميل بالجودة ${qLabel}.\n${escapeHtml(reason)}`,
            kb
          );
        } finally {
          if (downloaded) await downloaded.cleanup();
        }
      }
    });
  }
}

export const telegramBot = new TelegramBotManager();
