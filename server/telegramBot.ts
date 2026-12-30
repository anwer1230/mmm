import { Bot, InlineKeyboard, InputFile, Keyboard, webhookCallback } from 'grammy';
import type { Context } from 'grammy';
import type { RequestHandler } from 'express';
import { CACHE_TTL_MS, mediaCache } from './cache.ts';
import { getPrivacyModeDefault } from './config.ts';
import {
  buildExportFilename,
  generateDocxBuffer,
  generatePdfBuffer,
} from './docGenerator.ts';
import type { DocExportFormat, DocumentTextBlock } from './docGenerator.ts';
import { docSessions } from './docSessions.ts';
import {
  AiChatError,
  aiChat,
  isAiChatConfigured,
  renderChatFileBuffer,
} from './aiChat.ts';
import type { ChatFileFormat } from './aiChat.ts';
import { extractPageContent } from './pageExtractor.ts';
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
const VIDEO_CARDS_PER_BATCH = 5;
const DOC_LIST_PAGE_SIZE = 8;
const DEFAULT_BOT_USERNAME = 'Downloadanwer_bot';
const MAX_USER_PREFS = 5000;
const BTN_START_SELECT = '📝 تحديد نصوص لتحويلها';
const BTN_START_SELECT_LEGACY = 'تحديد نصوص لتحويلها';
const BTN_APPROVE_CONVERT = '✅ موافقة وتحويل';
const BTN_APPROVE_CONVERT_LEGACY = 'موافقة وتحويل';
const BTN_MAIN_MENU = '🏠 القائمة الرئيسية';
const BTN_OCR_HELP = '🖼️ استخراج نص صورة/PDF';
const BTN_DIRECT_CHAT = '💬 محادثة مباشرة';
const BTN_DIRECT_CHAT_LEGACY = 'محادثة مباشرة';
const BTN_EXTRACT_LINK = '🌐 استخراج محتوى رابط';
const BTN_EXTRACT_LINK_LEGACY = 'استخراج محتوى رابط';

const BOT_SHORT_DESCRIPTION =
  'فيديوهات داخل البوت، استخراج محتوى أي رابط، محادثة مباشرة تنشئ ملفات، وتحويل إلى Word وPDF.';
const BOT_DESCRIPTION =
  'مرحباً بك في أنور ميديا — المتصفح ومحمل الفيديو الشامل.\n\n' +
  '• عرض فيديوهات أي رابط كبطاقات مصوّرة مع التشغيل والتحميل داخل البوت\n' +
  '• استخراج محتوى أي رابط (نصوص + روابط + فيديو) مع نسخ/تحويل لملف/مشاركة\n' +
  '• محادثة مباشرة ذكية تجيب عن أي سؤال وتنشئ أي ملف\n' +
  '• استخراج النص الكامل من الصور وملفات PDF وتحويل النصوص إلى Word / PDF\n\n' +
  'اضغط Start أو زر القائمة (Menu) بالأسفل لعرض كل الأوامر.';

const BOT_COMMANDS = [
  { command: 'menu', description: '🏠 القائمة الرئيسية وأزرار التحكم' },
  { command: 'extract', description: '🌐 استخراج كل محتوى أي رابط (نسخ/ملف/مشاركة)' },
  { command: 'chat', description: '💬 محادثة مباشرة مع البوت وإنشاء ملفات' },
  { command: 'search', description: '🔎 بحث عن فيديو أو فتح رابط موقع' },
  { command: 'select', description: '📝 تحديد نصوص من المحادثة' },
  { command: 'pdf', description: '📄 تحويل النصوص المحددة إلى PDF' },
  { command: 'word', description: '📘 تحويل النصوص المحددة إلى Word' },
  { command: 'ocr', description: '🖼️ استخراج نص كامل من صورة أو PDF' },
  { command: 'translated', description: '🌐 أولوية النسخ المترجمة في البحث' },
  { command: 'privacy', description: '🛡️ وضع الخصوصية والوسيط' },
  { command: 'help', description: '❓ دليل الاستخدام والأزرار' },
  { command: 'start', description: '▶️ بدء وتشغيل البوت' },
];

const BIDI_MARKS_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
function normalizeButtonText(raw: string): string {
  return raw.replace(BIDI_MARKS_RE, '').replace(/\s+/g, ' ').trim();
}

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
  private readonly menuButtonSyncedChats = new Set<number>();
  private readonly extractWaitingUsers = new Set<string>();
  private readonly extractedUrlBySnippet = new Map<string, { url: string; title: string; playlistId?: string }>();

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
      await this.syncBotCommands(bot);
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
          allowed_updates: ['message', 'callback_query'],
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
          allowed_updates: ['message', 'callback_query'],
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

  private async syncBotCommands(bot: Bot): Promise<void> {
    const commandRegistrations: Array<{
      scope: { type: 'default' } | { type: 'all_private_chats' } | { type: 'all_group_chats' };
      language_code?: 'ar';
    }> = [
      { scope: { type: 'default' } },
      { scope: { type: 'all_private_chats' } },
      { scope: { type: 'all_group_chats' } },
      { scope: { type: 'default' }, language_code: 'ar' },
      { scope: { type: 'all_private_chats' }, language_code: 'ar' },
    ];
    for (const opts of commandRegistrations) {
      try {
        await bot.api.setMyCommands(BOT_COMMANDS, opts);
      } catch (err) {
        console.warn(
          `[telegram-bot] setMyCommands failed (${opts.scope.type}${opts.language_code ? `:${opts.language_code}` : ''}):`,
          redactSecretsInText(err instanceof Error ? err.message : 'unknown')
        );
      }
    }
    try {
      await bot.api.setChatMenuButton({
        menu_button: { type: 'commands' },
      });
    } catch (err) {
      console.warn(
        '[telegram-bot] failed to set global menu button:',
        redactSecretsInText(err instanceof Error ? err.message : 'unknown')
      );
    }
    try {
      await bot.api.setMyShortDescription(BOT_SHORT_DESCRIPTION);
      await bot.api.setMyDescription(BOT_DESCRIPTION);
    } catch (err) {
      console.warn(
        '[telegram-bot] failed to set bot descriptions:',
        redactSecretsInText(err instanceof Error ? err.message : 'unknown')
      );
    }
    console.log(`[telegram-bot] registered ${BOT_COMMANDS.length} commands, menu button, and descriptions for @${this.username}`);
  }

  private async ensureChatMenuButton(bot: Bot, chatId: number, force = false): Promise<void> {
    if (!force && this.menuButtonSyncedChats.has(chatId)) return;
    if (this.menuButtonSyncedChats.size > MAX_USER_PREFS) {
      const oldest = this.menuButtonSyncedChats.values().next().value;
      if (oldest !== undefined) this.menuButtonSyncedChats.delete(oldest);
    }
    this.menuButtonSyncedChats.add(chatId);
    await bot.api
      .setChatMenuButton({
        chat_id: chatId,
        menu_button: { type: 'commands' },
      })
      .catch(() => undefined);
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
      kb.text('▶️ تشغيل داخل البوت', `dplay|${item.id}`).row();
      this.buildOpenUrlButton(kb, '🌐 مشغل مباشر', watchUrl, isPrivate);
      kb.text('⬇️ تحميل', `dlm|${item.id}${backSuffix}`);
      if (siteItem && siteItem.id !== item.id) {
        const siteWatch = this.buildWatchUrl(`/watch?id=${encodeURIComponent(siteItem.id)}`, siteItem.url, privacyEnabled);
        kb.row();
        this.buildOpenUrlButton(kb, 'فتح وتصفح الموقع بالكامل', siteWatch, isPrivate);
      }
      if (item.url.startsWith('https://') || item.url.startsWith('http://')) {
        const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(item.url)}&text=${encodeURIComponent(item.title.slice(0, 120))}`;
        kb.row().url('📤 مشاركة الفيديو', shareUrl);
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

    if (items.some((it) => it.isVideo)) {
      kb.text('🎬 عرض الفيديوهات كبطاقات مصوّرة', `vcards|${playlist.id}|${safePage}`).row();
    }

    if (parentBack) {
      kb.text('العودة إلى نتائج البحث', `pl|${parentBack.playlistId}|${parentBack.page}`).row();
    }

    kb.text('تحديد نصوص وتحويلها (Word / PDF)', 'ds|new');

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
          const cachedPl = mediaCache.getPlaylist(result.playlist.id);
          const videoItems = cachedPl ? mediaCache.getPlaylistItems(cachedPl).filter((it) => it.isVideo) : [];
          if (videoItems.length > 0) {
            await this.sendVideoCardsBatch(ctx, chatId, videoItems, isPrivate, 0, result.playlist.id);
          }
          return;
        }
      }

      if (result.item) {
        const cached = mediaCache.getVideo(result.item.id);
        const siteItem = result.siteItem ? mediaCache.getVideo(result.siteItem.id) : null;
        if (cached) {
          if (cached.isVideo && cached.thumbnail && cached.thumbnail.startsWith('https://')) {
            const sentCard = await this.sendSingleVideoCard(ctx, chatId, cached, isPrivate, siteItem, parentBack);
            if (sentCard) {
              await ctx.api.deleteMessage(chatId, messageId).catch(() => undefined);
              return;
            }
          }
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
          'لم يتم العثور على أي نص واضح داخل هذا الملف.',
          new InlineKeyboard().text('تحديد نصوص يدوياً (Word / PDF)', 'ds|new')
        );
        return;
      }

      const chunks = splitTextForTelegram(extractedText);
      const charCount = extractedText.length;
      const userKey = docSessions.makeUserKey(chatId, ctx.from?.id);
      const docLabel = params.fileName && params.fileName !== 'photo.jpg' ? params.fileName : `نص ${params.kindLabel}`;
      const snippet = docSessions.rememberRecentText(userKey, extractedText, docLabel);
      const quickKb = this.buildOcrQuickKeyboard(snippet.id);

      // Single message — display verbatim in plain text with zero formatting loss
      if (chunks.length === 1) {
        const header = 'النص المستخرج كاملاً كما هو:\n\n';
        if (header.length + chunks[0].length <= 4090) {
          await ctx.api
            .editMessageText(status.chat.id, status.message_id, `${header}${chunks[0]}`, {
              link_preview_options: { is_disabled: true },
              reply_markup: quickKb,
            })
            .catch(async () => {
              await this.sendPlainTextWithRetry(ctx, chatId, `${header}${chunks[0]}`, replyToId);
              await ctx.api
                .sendMessage(chatId, 'هل تريد تحويل هذا النص أو إضافته إلى ملف؟', {
                  reply_markup: quickKb,
                })
                .catch(() => undefined);
            });
        } else {
          await ctx.api
            .editMessageText(status.chat.id, status.message_id, `تم استخراج النص كاملاً (${charCount} حرفاً):`)
            .catch(() => undefined);
          await this.sendPlainTextWithRetry(ctx, chatId, chunks[0], replyToId);
          await ctx.api
            .sendMessage(chatId, 'تحويل هذا النص أو إضافته لقائمة التحديد:', {
              reply_markup: quickKb,
            })
            .catch(() => undefined);
        }
      } else {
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

        await ctx.api
          .sendMessage(chatId, 'تحويل هذا النص المستخرج إلى Word / PDF أو إضافته إلى قائمة التحديد:', {
            reply_markup: quickKb,
          })
          .catch(() => undefined);
      }

      // If user is currently selecting texts for a combined document, auto-include this OCR text
      if (docSessions.isSelecting(userKey)) {
        docSessions.addText(userKey, extractedText, docLabel, true, snippet.id);
        await this.sendFreshSelectionMessage(ctx, chatId, userKey, 'تمت إضافة النص المستخرج تلقائياً إلى قائمتك.');
      }
    } catch (err) {
      const msg =
        err instanceof OcrError
          ? err.message
          : 'تعذر استخراج النص من هذا الملف حالياً. يرجى المحاولة مرة أخرى.';
      const fallbackKb = new InlineKeyboard().text('تحديد نصوص يدوياً (Word / PDF)', 'ds|new');
      await this.safeEditHtml(ctx, status.chat.id, status.message_id, escapeHtml(msg), fallbackKb);
    }
  }

  private buildVideoCardKeyboard(
    item: VideoItem,
    isPrivate: boolean,
    privacyEnabled = true,
    siteItem?: VideoItem | null,
    parentBack?: { playlistId: string; page: number }
  ): InlineKeyboard {
    const watchUrl = this.buildWatchUrl(`/watch?id=${encodeURIComponent(item.id)}`, item.streamUrl || item.url, privacyEnabled);
    const kb = new InlineKeyboard()
      .text('▶️ تشغيل داخل البوت', `dplay|${item.id}`)
      .row()
      .text('⬇️ متوسط (480p)', `dl|m|${item.id}`)
      .text('⬇️ عالي (1080p)', `dl|h|${item.id}`);
    kb.row();
    this.buildOpenUrlButton(kb, '🌐 مشغل مباشر', watchUrl, isPrivate);
    if (item.url.startsWith('https://') || item.url.startsWith('http://')) {
      const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(item.url)}&text=${encodeURIComponent(item.title.slice(0, 120))}`;
      kb.url('📤 مشاركة', shareUrl);
    }
    if (siteItem && siteItem.id !== item.id) {
      const siteWatch = this.buildWatchUrl(`/watch?id=${encodeURIComponent(siteItem.id)}`, siteItem.url, privacyEnabled);
      kb.row();
      this.buildOpenUrlButton(kb, 'فتح الموقع بالكامل', siteWatch, isPrivate);
    }
    if (parentBack) {
      kb.row().text('العودة إلى القائمة', `pl|${parentBack.playlistId}|${parentBack.page}`);
    }
    return kb;
  }

  private async sendSingleVideoCard(
    ctx: Context,
    chatId: number,
    item: VideoItem,
    isPrivate: boolean,
    siteItem?: VideoItem | null,
    parentBack?: { playlistId: string; page: number }
  ): Promise<boolean> {
    const dur = formatDuration(item.durationSec);
    const metaParts: string[] = [];
    if (item.translated) metaParts.push('مترجم');
    metaParts.push(item.publisher || item.host);
    if (dur) metaParts.push(dur);
    const caption =
      `🎬 <b>${escapeHtml(item.title.slice(0, 180))}</b>\n` +
      `<code>${escapeHtml(metaParts.join(' · '))}</code>\n` +
      `اختر <b>تشغيل داخل البوت</b> أو التحميل (متوسط / عالي):`;
    const kb = this.buildVideoCardKeyboard(
      item,
      isPrivate,
      this.getPrivacyMode(ctx.from?.id),
      siteItem,
      parentBack
    );
    if (item.thumbnail && item.thumbnail.startsWith('https://')) {
      try {
        await ctx.api.sendPhoto(chatId, item.thumbnail, {
          caption,
          parse_mode: 'HTML',
          reply_markup: kb,
        });
        return true;
      } catch {
        // Fallback below if Telegram cannot fetch thumbnail URL directly
      }
    }
    try {
      await ctx.api.sendMessage(chatId, caption, {
        parse_mode: 'HTML',
        reply_markup: kb,
        link_preview_options: { is_disabled: false },
      });
      return true;
    } catch {
      return false;
    }
  }

  private async sendVideoCardsBatch(
    ctx: Context,
    chatId: number,
    items: VideoItem[],
    isPrivate: boolean,
    offset: number,
    playlistId?: string
  ): Promise<void> {
    const slice = items.slice(offset, offset + VIDEO_CARDS_PER_BATCH);
    for (const item of slice) {
      await this.sendSingleVideoCard(ctx, chatId, item, isPrivate);
    }
    if (playlistId && offset + VIDEO_CARDS_PER_BATCH < items.length) {
      const remaining = items.length - (offset + VIDEO_CARDS_PER_BATCH);
      const nextOffset = offset + VIDEO_CARDS_PER_BATCH;
      const kb = new InlineKeyboard().text(
        `🎬 عرض المزيد من بطاقات الفيديو (${remaining} متبقية)`,
        `vcards|${playlistId}|${nextOffset}|raw`
      );
      await ctx.api
        .sendMessage(chatId, `تم عرض ${slice.length} فيديو كبطاقات مصوّرة.`, { reply_markup: kb })
        .catch(() => undefined);
    }
  }

  private buildExtractActionKeyboard(
    snippetId: string,
    pageUrl: string,
    title: string,
    playlistId?: string
  ): InlineKeyboard {
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(pageUrl)}&text=${encodeURIComponent(title.slice(0, 140))}`;
    const kb = new InlineKeyboard()
      .text('📋 نسخ النص', `ext|copy|${snippetId}`)
      .url('📤 مشاركة', shareUrl)
      .row()
      .text('📄 تحويل PDF', `ds|qpdf|${snippetId}`)
      .text('📘 تحويل Word', `ds|qdocx|${snippetId}`)
      .text('📝 تحويل TXT', `ext|txt|${snippetId}`)
      .row()
      .text('➕ إضافة لتحديد النصوص', `ds|add|${snippetId}`);
    if (playlistId) {
      kb.row().text('🎬 عرض الفيديوهات داخل البوت', `vcards|${playlistId}|0`);
    }
    kb.row().text('🏠 القائمة الرئيسية', 'cmd|menu');
    return kb;
  }

  private async sendExtractLinkGuide(ctx: Context, chatId: number, userKey: string): Promise<void> {
    aiChat.stop(userKey);
    docSessions.stopSelection(userKey);
    if (this.extractWaitingUsers.size > MAX_USER_PREFS) {
      const oldest = this.extractWaitingUsers.values().next().value;
      if (oldest !== undefined) this.extractWaitingUsers.delete(oldest);
    }
    this.extractWaitingUsers.add(userKey);
    const kb = new InlineKeyboard()
      .text('❌ إلغاء والعودة', 'ext|cancel')
      .row()
      .text('🏠 القائمة الرئيسية', 'cmd|menu');
    await ctx.api.sendMessage(
      chatId,
      '<b>🌐 استخراج محتوى أي رابط</b>\n\n' +
        'أرسل الآن أي رابط موقع أو مقال أو صفحة فيديو (مثال: <code>https://example.com/article</code> أو <code>example.com</code>).\n\n' +
        'سأستخرج لك <b>كامل المحتوى</b> (العنوان، الوصف، النص المقروء، أبرز الروابط، والفيديوهات إن وُجدت)، ثم أظهر لك خيارات:\n' +
        '• <b>📋 نسخ النص</b>\n' +
        '• <b>📄 PDF / 📘 Word / 📝 TXT</b>\n' +
        '• <b>📤 مشاركة</b>',
      { parse_mode: 'HTML', reply_markup: kb }
    );
  }

  private async handleLinkContentExtraction(
    ctx: Context,
    userKey: string,
    rawUrl: string,
    isPrivate: boolean
  ): Promise<void> {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    this.extractWaitingUsers.delete(userKey);

    const status = await ctx.reply('جاري فتح الرابط واستخراج كل محتواه (نصوص + روابط + فيديوهات)...');

    try {
      const page = await extractPageContent(rawUrl);

      let foundPlaylistId: string | undefined;
      if (page.hasVideoHints) {
        try {
          const mediaRes = await extractUrl(page.finalUrl);
          if (mediaRes.kind === 'playlist' && mediaRes.playlist) {
            foundPlaylistId = mediaRes.playlist.id;
          } else if (mediaRes.item) {
            const cached = mediaCache.getVideo(mediaRes.item.id);
            if (cached?.isVideo) {
              await this.sendSingleVideoCard(ctx, chatId, cached, isPrivate);
            }
          }
        } catch {
          // Non-fatal: still return full extracted page text cleanly
        }
      }

      const snippet = docSessions.rememberRecentText(
        userKey,
        page.formattedFullText,
        page.title
      );
      if (this.extractedUrlBySnippet.size > MAX_USER_PREFS) {
        const oldest = this.extractedUrlBySnippet.keys().next().value;
        if (oldest !== undefined) this.extractedUrlBySnippet.delete(oldest);
      }
      this.extractedUrlBySnippet.set(snippet.id, {
        url: page.finalUrl,
        title: page.title,
        playlistId: foundPlaylistId,
      });

      const actionKb = this.buildExtractActionKeyboard(
        snippet.id,
        page.finalUrl,
        page.title,
        foundPlaylistId
      );

      const header =
        `<b>🌐 ${escapeHtml(page.title.slice(0, 180))}</b>\n` +
        `<code>${escapeHtml(page.host)} · ${page.formattedFullText.length} حرفاً · ${page.links.length} رابط</code>\n\n`;

      const chunks = splitTextForTelegram(page.formattedFullText);
      const firstPreview = escapeHtml((chunks[0] || '').slice(0, 3400));
      await this.safeEditHtml(
        ctx,
        status.chat.id,
        status.message_id,
        `${header}${firstPreview}`,
        chunks.length <= 1 ? actionKb : undefined
      );

      if (chunks.length > 1) {
        const maxChunks = Math.min(chunks.length, 6);
        for (let i = 1; i < maxChunks; i += 1) {
          const isLast = i === maxChunks - 1;
          await ctx.reply(chunks[i], isLast ? { reply_markup: actionKb } : undefined);
        }
        if (chunks.length > maxChunks) {
          await ctx.reply(
            `تم عرض أول ${maxChunks} أجزاء من المحتوى. استخدم أزرار PDF / Word / TXT أعلاه للحصول على المحتوى الكامل في ملف واحد.`,
            { reply_markup: actionKb }
          );
        }
      }
    } catch (err) {
      const msg =
        err instanceof UrlValidationError
          ? err.message
          : 'تعذر استخراج محتوى هذا الرابط حالياً. تأكد من صحة الرابط أو أنه لا يتطلب تسجيل دخول.';
      const fallbackKb = new InlineKeyboard()
        .text('🌐 تجربة رابط آخر', 'ext|start')
        .row()
        .text('🏠 القائمة الرئيسية', 'cmd|menu');
      await this.safeEditHtml(ctx, status.chat.id, status.message_id, escapeHtml(msg), fallbackKb);
    }
  }

  private buildPersistentKeyboard(): Keyboard {
    return new Keyboard()
      .text(BTN_EXTRACT_LINK)
      .text(BTN_DIRECT_CHAT)
      .row()
      .text(BTN_START_SELECT)
      .text(BTN_APPROVE_CONVERT)
      .row()
      .text(BTN_OCR_HELP)
      .text(BTN_MAIN_MENU)
      .resized()
      .persistent();
  }

  private buildMainMenuKeyboard(): InlineKeyboard {
    return new InlineKeyboard()
      .text('🌐 استخراج محتوى رابط', 'ext|start')
      .text('💬 محادثة مباشرة', 'chat|start')
      .row()
      .text('📝 تحديد نصوص وتحويلها (Word / PDF)', 'ds|new')
      .row()
      .text('📄 تحويل إلى PDF', 'cmd|pdf')
      .text('📘 تحويل إلى Word', 'cmd|word')
      .row()
      .text('🖼️ استخراج نص من صورة أو PDF', 'cmd|ocr')
      .row()
      .text('🔎 بحث عن فيديو / فتح موقع', 'cmd|search')
      .row()
      .text('🌐 أولوية المترجم', 'cmd|tr')
      .text('🛡️ الخصوصية والوسيط', 'cmd|privacy');
  }

  private buildChatControlKeyboard(): InlineKeyboard {
    return new InlineKeyboard()
      .text('📥 تصدير كل النصوص ملف', 'chat|export')
      .row()
      .text('🗑️ مسح المحادثة', 'chat|clear')
      .text('❌ إغلاق المحادثة', 'chat|stop')
      .row()
      .text('🏠 القائمة الرئيسية', 'cmd|menu');
  }

  private buildChatExportFormatKeyboard(): InlineKeyboard {
    return new InlineKeyboard()
      .text('📄 PDF (.pdf)', 'chat|exfmt|pdf')
      .text('📘 Word (.docx)', 'chat|exfmt|docx')
      .text('📝 TXT (.txt)', 'chat|exfmt|txt')
      .row()
      .text('← رجوع للمحادثة', 'chat|start');
  }

  private async sendDirectChatIntro(ctx: Context, chatId: number, userKey: string): Promise<void> {
    docSessions.stopSelection(userKey);
    aiChat.start(userKey);
    const capturedCount = docSessions.getAllCapturedBlocks(userKey).length;
    const statusLine = isAiChatConfigured()
      ? 'المحادثة المباشرة <b>مفعّلة الآن</b> — اكتب أي سؤال أو طلب مباشرة هنا.'
      : 'تنبيه: <i>مفتاح GEMINI_API_KEY غير مضبوط حالياً على الخادم. لا يزال بإمكانك استخدام زر «تصدير كل النصوص ملف» لتجميع نصوص الجلسة.</i>';
    await ctx.api.sendMessage(
      chatId,
      `<b>💬 محادثة مباشرة مع البوت</b>\n\n` +
        `${statusLine}\n\n` +
        `• اسأل أي سؤال في أي مجال وسأجيبك فوراً.\n` +
        `• اطلب إنشاء أي ملف (مثال: <i>«أنشئ لي ملف PDF عن خطة دراسة»</i> أو <i>«سوي ملف Word رسالة رسمية»</i> أو <i>«أنشئ ملف CSV/JSON/TXT/HTML»</i>).\n` +
        `• اطلب: <i>«انسخ كل النصوص في البوت وسويها ملف PDF»</i> — وسيتم تجميع كل النصوص الملتقطة في هذه الجلسة (<b>${capturedCount}</b> نص حالياً) وتحويلها إلى ملف فوراً.\n` +
        `• لنصوص من محادثة سابقة أو بوت آخر: أعد توجيهها (Forward) أو الصقها هنا وسأضمّها كلها في الملف.\n\n` +
        `للعودة إلى البحث عن الفيديو في أي وقت اضغط <b>«إغلاق المحادثة»</b>.`,
      {
        parse_mode: 'HTML',
        reply_markup: this.buildChatControlKeyboard(),
      }
    );
  }

  private async exportAllCapturedTextsToFile(
    ctx: Context,
    chatId: number,
    userKey: string,
    format: ChatFileFormat
  ): Promise<void> {
    const captured = docSessions.getAllCapturedBlocks(userKey);
    const blocks: DocumentTextBlock[] = captured.map((it) => ({
      label: it.label,
      text: it.text,
    }));

    if (blocks.length === 0) {
      const history = aiChat.getHistory(userKey);
      for (const turn of history) {
        if (turn.text.trim()) {
          blocks.push({
            label: turn.role === 'user' ? 'رسالة المستخدم' : 'رد البوت',
            text: turn.text.trim(),
          });
        }
      }
    }

    if (blocks.length === 0) {
      await ctx.api.sendMessage(
        chatId,
        'لا توجد نصوص ملتقطة داخل هذه الجلسة بعد.\n\n' +
          'لا يسمح تيليجرام لأي بوت بقراءة رسائل قديمة أو من بوت آخر تلقائياً؛ لذا <b>أعد توجيه (Forward)</b> أو <b>الصق</b> النصوص التي تريد نسخها هنا الآن، ثم اضغط <b>«تصدير كل النصوص ملف»</b> وسيتم تحويلها كلها فوراً.',
        {
          parse_mode: 'HTML',
          reply_markup: this.buildChatControlKeyboard(),
        }
      );
      return;
    }

    const totalChars = blocks.reduce((sum, b) => sum + b.text.length, 0);
    const { buffer, filename } = await renderChatFileBuffer(
      format,
      'كل نصوص المحادثة والبوت',
      blocks
    );
    await ctx.api.sendDocument(chatId, new InputFile(buffer, filename), {
      caption: `تم تجميع وتصدير كل النصوص (${blocks.length} نص · ${totalChars} حرفاً) بصيغة ${format.toUpperCase()}.`,
      reply_markup: this.buildChatControlKeyboard(),
    });
  }

  private async handleDirectChatMessage(
    ctx: Context,
    userKey: string,
    rawText: string
  ): Promise<void> {
    const chatId = ctx.chat?.id;
    if (!chatId) return;

    docSessions.rememberRecentText(userKey, rawText);
    await ctx.api.sendChatAction(chatId, 'typing').catch(() => undefined);

    try {
      const captured = docSessions.getAllCapturedBlocks(userKey).map((it) => ({
        label: it.label,
        text: it.text,
      }));
      const result = await aiChat.sendTurn(userKey, rawText, captured);

      const chunks = splitTextForTelegram(result.reply);
      const replyKb = this.buildChatControlKeyboard();
      for (let i = 0; i < chunks.length && i < MAX_OCR_TELEGRAM_MESSAGES; i += 1) {
        const isLast = i === Math.min(chunks.length, MAX_OCR_TELEGRAM_MESSAGES) - 1;
        await ctx.reply(chunks[i], isLast ? { reply_markup: replyKb } : undefined);
      }

      if (result.action === 'copy_bot_texts_to_file') {
        await this.exportAllCapturedTextsToFile(ctx, chatId, userKey, result.copyFormat || 'docx');
        return;
      }

      if (result.action === 'create_file' && result.file) {
        const { buffer, filename } = await renderChatFileBuffer(
          result.file.format,
          result.file.title,
          [{ label: result.file.title, text: result.file.content }]
        );
        docSessions.rememberRecentText(userKey, result.file.content, result.file.title);
        await ctx.api.sendDocument(chatId, new InputFile(buffer, filename), {
          caption: `تم إنشاء الملف: ${result.file.title} (${result.file.format.toUpperCase()})`,
          reply_markup: replyKb,
        });
      }
    } catch (err) {
      const message =
        err instanceof AiChatError
          ? err.message
          : 'تعذر إكمال طلبك في المحادثة المباشرة حالياً. حاول مرة أخرى.';
      await ctx.reply(message, {
        reply_markup: this.buildChatControlKeyboard(),
      });
    }
  }

  private async sendPrivacyStatus(ctx: Context, userId: number): Promise<void> {
    const enabled = this.getPrivacyMode(userId);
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
  }

  private buildOcrQuickKeyboard(snippetId: string): InlineKeyboard {
    return new InlineKeyboard()
      .text('تحويل إلى Word', `ds|qdocx|${snippetId}`)
      .text('تحويل إلى PDF', `ds|qpdf|${snippetId}`)
      .row()
      .text('إضافة إلى تحديد النصوص', `ds|add|${snippetId}`)
      .row()
      .text('💬 اسأل عن النص في محادثة مباشرة', 'chat|start');
  }

  private buildDocSelectionPayload(
    userKey: string,
    page = 0,
    note?: string
  ): { text: string; keyboard: InlineKeyboard } {
    const session = docSessions.getSession(userKey);
    const items = session?.items ?? [];
    const selectedItems = items.filter((it) => it.selected);
    const totalChars = selectedItems.reduce((sum, it) => sum + it.text.length, 0);
    const selecting = session?.selecting === true;

    const totalPages = Math.max(1, Math.ceil(items.length / DOC_LIST_PAGE_SIZE));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const start = safePage * DOC_LIST_PAGE_SIZE;
    const slice = items.slice(start, start + DOC_LIST_PAGE_SIZE);

    const kb = new InlineKeyboard();
    slice.forEach((item, idx) => {
      const num = start + idx + 1;
      const mark = item.selected ? '☑️' : '⬜';
      const cleanLabel = item.label.replace(/\s+/g, ' ').trim();
      const maxLen = 36;
      const short = cleanLabel.length > maxLen ? `${cleanLabel.slice(0, maxLen - 1)}…` : cleanLabel;
      kb.text(`${mark} ${num}. ${short}`, `dst|${item.id}|${safePage}`).row();
    });

    if (totalPages > 1) {
      if (safePage > 0) kb.text('السابق', `dsp|${safePage - 1}`);
      kb.text(`${safePage + 1} / ${totalPages}`, 'noop');
      if (safePage < totalPages - 1) kb.text('التالي', `dsp|${safePage + 1}`);
      kb.row();
    }

    if (items.length > 0) {
      kb.text('تحديد الكل', `dsa|1|${safePage}`).text('إلغاء التحديد', `dsa|0|${safePage}`).row();
      kb.text('حذف الأخير', `dsr|last|${safePage}`).text('مسح القائمة', 'dsr|all').row();
    }

    kb.text(`موافقة وتحويل (${selectedItems.length})`, 'dsm|fmt').row();
    if (selecting) {
      kb.text('إغلاق وضع التحديد', 'ds|stop');
    } else {
      kb.text('تفعيل وضع التحديد لإضافة نصوص', 'ds|start');
    }

    const noteLine = note ? `\n\n<i>${escapeHtml(note)}</i>` : '';
    const statusLine = selecting
      ? 'وضع التحديد <b>مفعّل الآن</b>: أي نص ترسله أو تعيد توجيهه من داخل المحادثة يُضاف تلقائياً للقائمة.'
      : 'وضع التحديد متوقف حالياً.';

    const bodyLine =
      items.length === 0
        ? 'لم تتم إضافة أي نصوص بعد.\nأرسل أو أعد توجيه (Forward) النصوص التي تريد تحويلها هنا.'
        : `المحدد حالياً: <b>${selectedItems.length}</b> من <b>${items.length}</b> نص (<b>${totalChars}</b> حرفاً).\nاضغط على أي نص أدناه لتحديده أو إلغاء تحديده، ثم اضغط <b>موافقة وتحويل</b>.`;

    return {
      text: `<b>تحديد النصوص وتحويلها إلى Word / PDF</b>\n${statusLine}\n\n${bodyLine}${noteLine}`,
      keyboard: kb,
    };
  }

  private buildDocFormatPayload(
    selectedCount: number,
    totalChars: number
  ): { text: string; keyboard: InlineKeyboard } {
    const kb = new InlineKeyboard()
      .text('تحويل إلى Word (.docx)', 'dexp|docx')
      .text('تحويل إلى PDF (.pdf)', 'dexp|pdf')
      .row()
      .text('تحويل لكلاهما (Word + PDF)', 'dexp|both')
      .row()
      .text('رجوع لتعديل التحديد', 'ds|open|0');

    return {
      text:
        `<b>اختر صيغة الملف المطلوب</b>\n\n` +
        `النصوص المحددة: <b>${selectedCount}</b> نص · إجمالي <b>${totalChars}</b> حرفاً.\n` +
        `اضغط على الصيغة لتحويل النصوص المحددة فوراً وإرسال الملف داخل المحادثة:`,
      keyboard: kb,
    };
  }

  private async sendFreshSelectionMessage(
    ctx: Context,
    chatId: number,
    userKey: string,
    note?: string
  ): Promise<void> {
    const payload = this.buildDocSelectionPayload(userKey, 0, note);
    const sent = await ctx.api.sendMessage(chatId, payload.text, {
      parse_mode: 'HTML',
      reply_markup: payload.keyboard,
      link_preview_options: { is_disabled: true },
    });
    docSessions.setControlMessageId(userKey, sent.message_id);
  }

  private async exportBlocksToChat(
    ctx: Context,
    chatId: number,
    blocks: DocumentTextBlock[],
    mode: DocExportFormat | 'both',
    opts?: { statusMessageId?: number; title?: string; afterExportKeyboard?: InlineKeyboard }
  ): Promise<void> {
    const totalChars = blocks.reduce((sum, b) => sum + b.text.length, 0);
    const docTitle = opts?.title || 'النصوص المحددة';
    const label =
      mode === 'docx'
        ? 'ملف Word (.docx)'
        : mode === 'pdf'
          ? 'ملف PDF (.pdf)'
          : 'ملفي Word وPDF';

    let statusMsgId = opts?.statusMessageId;
    if (statusMsgId) {
      await this.safeEditHtml(ctx, chatId, statusMsgId, `جاري إنشاء <b>${label}</b> (${totalChars} حرفاً)...`);
    } else {
      const sent = await ctx.api.sendMessage(chatId, `جاري إنشاء <b>${label}</b> (${totalChars} حرفاً)...`, {
        parse_mode: 'HTML',
      });
      statusMsgId = sent.message_id;
    }

    const formats: DocExportFormat[] = mode === 'both' ? ['docx', 'pdf'] : [mode];
    for (const fmt of formats) {
      const buffer =
        fmt === 'docx'
          ? await generateDocxBuffer(blocks, docTitle)
          : await generatePdfBuffer(blocks, docTitle);
      const filename = buildExportFilename(fmt, docTitle);
      const fmtLabel = fmt === 'docx' ? 'Word (.docx)' : 'PDF (.pdf)';
      await ctx.api.sendDocument(chatId, new InputFile(buffer, filename), {
        caption: `تم التحويل إلى ${fmtLabel} · ${blocks.length} نص · ${totalChars} حرفاً`,
      });
    }

    const doneText =
      formats.length === 2
        ? `تم إنشاء وإرسال ملفَي <b>Word (.docx)</b> و<b>PDF (.pdf)</b> بنجاح (${blocks.length} نص).`
        : `تم إنشاء وإرسال ملف <b>${formats[0] === 'docx' ? 'Word (.docx)' : 'PDF (.pdf)'}</b> بنجاح (${blocks.length} نص).`;

    if (statusMsgId) {
      await this.safeEditHtml(ctx, chatId, statusMsgId, doneText, opts?.afterExportKeyboard);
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
      '• <b>تحديد النصوص وتحويلها إلى Word / PDF:</b> اضغط زر <b>«تحديد نصوص لتحويلها»</b> أو الأمر /select لاختيار أي نصوص من المحادثة وتحويلها مباشرة إلى ملف Word أو PDF.\n' +
      '• <b>💬 محادثة مباشرة:</b> اضغط زر <b>«محادثة مباشرة»</b> أو الأمر /chat للتحدث مع البوت وطلب إجابات أو إنشاء ملفات أو نسخ نصوص الجلسة إلى ملف.\n' +
      '• <b>الأوامر:</b> /menu القائمة الرئيسية · /chat محادثة مباشرة · /search بحث أو فتح موقع · /select تحديد وتحويل النصوص · /ocr استخراج نص · /translated أولوية المترجم · /privacy الخصوصية والوسيط.';

    const sendMainMenu = async (ctx: Context) => {
      const isPrivate = ctx.chat?.type === 'private';
      if (isPrivate && ctx.chat) {
        await this.ensureChatMenuButton(bot, ctx.chat.id, true);
      }
      const inlineKb = this.buildMainMenuKeyboard();
      await ctx.reply(welcomeText, {
        parse_mode: 'HTML',
        reply_markup: isPrivate ? this.buildPersistentKeyboard() : inlineKb,
      });
      if (isPrivate) {
        await ctx.reply('<b>🏠 القائمة الرئيسية — اختر الوظيفة المطلوبة:</b>', {
          parse_mode: 'HTML',
          reply_markup: inlineKb,
        });
      }
    };

    const sendOcrGuide = async (ctx: Context) => {
      const kb = new InlineKeyboard()
        .text('📝 تحديد نصوص يدوياً (Word / PDF)', 'ds|new')
        .row()
        .text('🏠 القائمة الرئيسية', 'cmd|menu');
      await ctx.reply(
        '<b>🖼️ استخراج النص الكامل من الصور وملفات PDF</b>\n\n' +
          'أرسل الآن أي <b>صورة</b> (JPG / PNG / WebP / GIF / BMP / TIFF / HEIC) أو <b>ملف PDF</b> مباشرة في هذه المحادثة، وسأستخرج لك كامل محتواه النصي حرفياً كما هو مع أزرار تحويل فوري إلى <b>Word</b> أو <b>PDF</b>.',
        { parse_mode: 'HTML', reply_markup: kb }
      );
    };

    const sendSearchGuide = async (ctx: Context) => {
      const kb = new InlineKeyboard()
        .text('🌐 تبديل أولوية المترجم', 'cmd|tr')
        .row()
        .text('🏠 القائمة الرئيسية', 'cmd|menu');
      await ctx.reply(
        '<b>🔎 البحث الذكي وفتح المواقع</b>\n\n' +
          '• <b>ابحث في جميع المواقع:</b> اكتب اسم الفيديو أو الفيلم مباشرة.\n' +
          '• <b>ابحث داخل موقع محدد:</b> <code>site:youtube.com شرح بايثون</code> أو <code>شرح بايثون | youtube.com</code>.\n' +
          '• <b>افتح أي موقع مباشرة:</b> أرسل رابط الموقع أو النطاق مثل <code>vimeo.com</code> لاستخراج فيديوهاته للمشاهدة أو التحميل.',
        { parse_mode: 'HTML', reply_markup: kb }
      );
    };

    bot.command(['start', 'menu', 'help'], async (ctx) => {
      await sendMainMenu(ctx);
    });

    bot.command('chat', async (ctx) => {
      const isPrivate = ctx.chat.type === 'private';
      if (isPrivate) {
        await this.ensureChatMenuButton(bot, ctx.chat.id);
      }
      const userKey = docSessions.makeUserKey(ctx.chat.id, ctx.from?.id);
      const arg = (ctx.match || '').trim();
      docSessions.stopSelection(userKey);
      aiChat.start(userKey);
      if (arg) {
        await this.handleDirectChatMessage(ctx, userKey, arg);
      } else {
        await this.sendDirectChatIntro(ctx, ctx.chat.id, userKey);
      }
    });

    bot.command('extract', async (ctx) => {
      const isPrivate = ctx.chat.type === 'private';
      if (isPrivate) {
        await this.ensureChatMenuButton(bot, ctx.chat.id);
      }
      const userKey = docSessions.makeUserKey(ctx.chat.id, ctx.from?.id);
      const arg = (ctx.match || '').trim();
      if (arg) {
        await this.handleLinkContentExtraction(ctx, userKey, arg, isPrivate);
      } else {
        await this.sendExtractLinkGuide(ctx, ctx.chat.id, userKey);
      }
    });

    bot.command('ocr', async (ctx) => {
      await sendOcrGuide(ctx);
    });

    bot.command('search', async (ctx) => {
      const query = (ctx.match || '').trim();
      if (!query) {
        await sendSearchGuide(ctx);
        return;
      }
      const isPrivate = ctx.chat.type === 'private';
      const preferTranslated = this.getPreferTranslated(ctx.from?.id);
      const parsed = parseSmartInput(query);
      if (parsed.kind === 'url') {
        const status = await ctx.reply('جاري فتح الموقع واستخراج كل ما فيه...');
        await this.openAndExtractIntoMessage(ctx, status.chat.id, status.message_id, parsed.url, isPrivate);
        return;
      }
      const preview = sanitizeAndFixTitle(parsed.query) || parsed.query;
      const status = await ctx.reply(
        `جاري البحث عن: <b>${escapeHtml(preview)}</b>${preferTranslated ? ' (الأولوية للمترجم)' : ''}...`,
        { parse_mode: 'HTML' }
      );
      try {
        const searchRes = await searchVideosSmart({
          query: parsed.query,
          siteDomain: parsed.kind === 'site-search' ? parsed.siteDomain : undefined,
          sourceUrl: parsed.kind === 'site-search' ? parsed.sourceUrl : undefined,
          preferTranslated,
        });
        if (searchRes.playlist) {
          const payload = this.buildPlaylistPayload(searchRes.playlist.id, 0, isPrivate);
          if (payload) {
            await this.safeEditHtml(ctx, status.chat.id, status.message_id, payload.text, payload.keyboard);
            return;
          }
        }
        await this.safeEditHtml(ctx, status.chat.id, status.message_id, `لم يتم العثور على نتائج لـ: <b>${escapeHtml(preview)}</b>.`);
      } catch {
        await this.safeEditHtml(ctx, status.chat.id, status.message_id, 'حدث خطأ أثناء البحث. يرجى المحاولة مرة أخرى.');
      }
    });

    bot.command(['select', 'doc', 'word', 'pdf'], async (ctx) => {
      const isPrivate = ctx.chat.type === 'private';
      if (isPrivate) {
        await this.ensureChatMenuButton(bot, ctx.chat.id);
      }
      const userKey = docSessions.makeUserKey(ctx.chat.id, ctx.from?.id);
      aiChat.stop(userKey);
      docSessions.startSelection(userKey);
      if (isPrivate) {
        await ctx.reply('تم تفعيل أزرار التحكم أسفل المحادثة.', {
          reply_markup: this.buildPersistentKeyboard(),
        });
      }
      const cmdRaw = (ctx.message?.text || '').trim().split(/\s+/)[0]?.toLowerCase() || '';
      const hint = cmdRaw.startsWith('/pdf')
        ? 'أرسل أو أعد توجيه النصوص التي تريد تحويلها إلى ملف PDF ثم اضغط موافقة وتحويل.'
        : cmdRaw.startsWith('/word')
          ? 'أرسل أو أعد توجيه النصوص التي تريد تحويلها إلى ملف Word ثم اضغط موافقة وتحويل.'
          : undefined;
      await this.sendFreshSelectionMessage(ctx, ctx.chat.id, userKey, hint);
    });

    bot.command('privacy', async (ctx) => {
      const userId = ctx.from?.id;
      if (!userId) return;
      const arg = (ctx.match || '').trim().toLowerCase();
      if (arg === 'on' || arg === '1' || arg === 'تفعيل') {
        this.setPrivacyMode(userId, true);
      } else if (arg === 'off' || arg === '0' || arg === 'ايقاف' || arg === 'إيقاف') {
        this.setPrivacyMode(userId, false);
      }
      await this.sendPrivacyStatus(ctx, userId);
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

      if (ctx.chat.type === 'private') {
        void this.ensureChatMenuButton(bot, ctx.chat.id);
      }

      const normalizedText = normalizeButtonText(rawText);
      const userKey = docSessions.makeUserKey(ctx.chat.id, ctx.from?.id);

      // Persistent reply-keyboard buttons (normalized to strip invisible BiDi markers)
      if (normalizedText === normalizeButtonText(BTN_MAIN_MENU) || normalizedText === 'القائمة الرئيسية') {
        await sendMainMenu(ctx);
        return;
      }

      if (
        normalizedText === normalizeButtonText(BTN_EXTRACT_LINK) ||
        normalizedText === BTN_EXTRACT_LINK_LEGACY
      ) {
        await this.sendExtractLinkGuide(ctx, ctx.chat.id, userKey);
        return;
      }

      if (
        normalizedText === normalizeButtonText(BTN_DIRECT_CHAT) ||
        normalizedText === BTN_DIRECT_CHAT_LEGACY
      ) {
        this.extractWaitingUsers.delete(userKey);
        await this.sendDirectChatIntro(ctx, ctx.chat.id, userKey);
        return;
      }

      if (normalizedText === 'إغلاق المحادثة') {
        aiChat.stop(userKey);
        await ctx.reply('تم إغلاق المحادثة المباشرة والعودة للوضع العادي (البحث وفتح المواقع).', {
          reply_markup: this.buildMainMenuKeyboard(),
        });
        return;
      }

      if (normalizedText === normalizeButtonText(BTN_OCR_HELP) || normalizedText === 'استخراج نص صورة/PDF') {
        await sendOcrGuide(ctx);
        return;
      }

      if (
        normalizedText === normalizeButtonText(BTN_START_SELECT) ||
        normalizedText === BTN_START_SELECT_LEGACY
      ) {
        aiChat.stop(userKey);
        docSessions.startSelection(userKey);
        await this.sendFreshSelectionMessage(ctx, ctx.chat.id, userKey);
        return;
      }

      if (
        normalizedText === normalizeButtonText(BTN_APPROVE_CONVERT) ||
        normalizedText === BTN_APPROVE_CONVERT_LEGACY
      ) {
        const selected = docSessions.getSelectedEntries(userKey);
        if (selected.length === 0) {
          aiChat.stop(userKey);
          docSessions.startSelection(userKey);
          await this.sendFreshSelectionMessage(
            ctx,
            ctx.chat.id,
            userKey,
            'حدد نصاً واحداً على الأقل أو أرسل نصوصاً هنا أولاً ثم اضغط موافقة وتحويل.'
          );
          return;
        }
        const totalChars = selected.reduce((sum, it) => sum + it.text.length, 0);
        const fmtPayload = this.buildDocFormatPayload(selected.length, totalChars);
        await ctx.reply(fmtPayload.text, {
          parse_mode: 'HTML',
          reply_markup: fmtPayload.keyboard,
        });
        return;
      }

      // Link content extraction mode: accept any URL/domain sent after pressing «استخراج محتوى رابط»
      if (this.extractWaitingUsers.has(userKey)) {
        const parsedExtract = parseSmartInput(rawText);
        if (parsedExtract.kind === 'url') {
          await this.handleLinkContentExtraction(ctx, userKey, parsedExtract.url, ctx.chat.type === 'private');
          return;
        }
        await ctx.reply(
          'أرسل رابطاً صحيحاً (مثل <code>https://example.com</code> أو <code>example.com</code>)، أو اضغط زر القائمة الرئيسية للإلغاء.',
          {
            parse_mode: 'HTML',
            reply_markup: new InlineKeyboard().text('❌ إلغاء والعودة', 'ext|cancel'),
          }
        );
        return;
      }

      // Direct AI chat mode: answers any question and creates/exports files on request
      if (aiChat.isActive(userKey)) {
        await this.handleDirectChatMessage(ctx, userKey, rawText);
        return;
      }

      // While selection mode is active, capture every sent or forwarded text straight into the basket
      if (docSessions.isSelecting(userKey)) {
        const saved = docSessions.rememberRecentText(userKey, rawText);
        const added = docSessions.addText(userKey, rawText, saved.label, true, saved.id);
        await this.sendFreshSelectionMessage(
          ctx,
          ctx.chat.id,
          userKey,
          added
            ? 'تمت إضافة النص وتحديده تلقائياً.'
            : 'وصلت إلى الحد الأقصى للقائمة؛ اضغط موافقة وتحويل أو امسح بعض العناصر.'
        );
        return;
      }

      // Always keep a bounded copy of incoming text snippets so "copy all texts in bot to file" works cleanly
      docSessions.rememberRecentText(userKey, rawText);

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

      const userKey = docSessions.makeUserKey(msg.chat.id, ctx.from?.id);

      // Link content extraction actions: ext|...
      if (action === 'ext') {
        const sub = parts[1];
        if (sub === 'start') {
          await this.sendExtractLinkGuide(ctx, msg.chat.id, userKey);
          return;
        }
        if (sub === 'cancel') {
          this.extractWaitingUsers.delete(userKey);
          await ctx.reply('تم إلغاء وضع استخراج المحتوى والعودة للوضع العادي.', {
            reply_markup: this.buildMainMenuKeyboard(),
          });
          return;
        }
        if (sub === 'copy' && parts[2]) {
          const snippet = docSessions.getRecentById(userKey, parts[2]);
          if (!snippet) {
            await ctx.reply('انتهت صلاحية هذا النص. أعد إرسال الرابط لاستخراجه من جديد.');
            return;
          }
          const chunks = splitTextForTelegram(snippet.text);
          for (let i = 0; i < Math.min(chunks.length, 6); i += 1) {
            await ctx.reply(chunks[i]);
          }
          return;
        }
        if (sub === 'txt' && parts[2]) {
          const snippet = docSessions.getRecentById(userKey, parts[2]);
          if (!snippet) {
            await ctx.reply('انتهت صلاحية هذا النص. أعد إرسال الرابط لاستخراجه من جديد.');
            return;
          }
          const { buffer, filename } = await renderChatFileBuffer('txt', snippet.label, [
            { label: snippet.label, text: snippet.text },
          ]);
          await ctx.api.sendDocument(msg.chat.id, new InputFile(buffer, filename), {
            caption: `تم تحويل المحتوى إلى ملف TXT (${snippet.text.length} حرفاً).`,
          });
          return;
        }
      }

      // Send playlist videos as real thumbnail cards: vcards|<playlistId>|<pageOrOffset>[|raw]
      if (action === 'vcards') {
        const playlistId = parts[1];
        const rawIdx = Number.parseInt(parts[2] ?? '0', 10) || 0;
        const isRawOffset = parts[3] === 'raw';
        if (!isValidId(playlistId)) return;
        const playlist = mediaCache.getPlaylist(playlistId);
        if (!playlist) {
          await ctx.reply('انتهت صلاحية القائمة، أعد إرسال الرابط أو البحث.');
          return;
        }
        const videoItems = mediaCache.getPlaylistItems(playlist).filter((it) => it.isVideo);
        if (videoItems.length === 0) {
          await ctx.reply('لا توجد فيديوهات قابلة للعرض كبطاقات داخل هذه القائمة.');
          return;
        }
        const offset = isRawOffset ? rawIdx : rawIdx * TELEGRAM_PAGE_SIZE;
        await this.sendVideoCardsBatch(ctx, msg.chat.id, videoItems, isPrivate, offset, playlistId);
        return;
      }

      // Play video directly inside Telegram chat as a streaming video: dplay|<itemId>
      if (action === 'dplay') {
        const itemId = parts[1];
        if (!isValidId(itemId)) return;
        const item = mediaCache.getVideo(itemId);
        if (!item) {
          await ctx.reply('انتهت صلاحية الجلسة، يرجى إعادة إرسال الرابط.');
          return;
        }
        const statusMsg = await ctx.reply(
          `⏳ جاري تجهيز الفيديو للتشغيل داخل البوت...\n<code>${escapeHtml(item.title.slice(0, 100))}</code>`,
          { parse_mode: 'HTML' }
        );
        let downloaded: Awaited<ReturnType<typeof downloadItemFile>> | null = null;
        try {
          downloaded = await downloadItemFile(item, 'medium', { forTelegram: true });
          const sizeMb = downloaded.fileSizeBytes / (1024 * 1024);
          if (sizeMb > TELEGRAM_MAX_UPLOAD_MB) {
            const kb = new InlineKeyboard();
            const watchUrl = this.buildWatchUrl(
              `/watch?id=${encodeURIComponent(item.id)}`,
              item.streamUrl || item.url,
              this.getPrivacyMode(ctx.from?.id)
            );
            this.buildOpenUrlButton(kb, '▶️ تشغيل في المشغل المباشر', watchUrl, isPrivate);
            await this.safeEditHtml(
              ctx,
              statusMsg.chat.id,
              statusMsg.message_id,
              `حجم الفيديو (<b>${sizeMb.toFixed(1)} MB</b>) أكبر من حد التشغيل المضمّن في تيليجرام (50 MB). افتحه عبر المشغل المباشر:`,
              kb
            );
            return;
          }
          await ctx.api.sendVideo(msg.chat.id, new InputFile(downloaded.filePath, downloaded.filename), {
            caption: `▶️ <b>${escapeHtml(item.title.slice(0, 180))}</b>`,
            parse_mode: 'HTML',
            supports_streaming: true,
          });
          await ctx.api.deleteMessage(statusMsg.chat.id, statusMsg.message_id).catch(() => undefined);
        } catch {
          const kb = new InlineKeyboard();
          const watchUrl = this.buildWatchUrl(
            `/watch?id=${encodeURIComponent(item.id)}`,
            item.streamUrl || item.url,
            this.getPrivacyMode(ctx.from?.id)
          );
          this.buildOpenUrlButton(kb, '🌐 تشغيل في المشغل المباشر', watchUrl, isPrivate);
          await this.safeEditHtml(
            ctx,
            statusMsg.chat.id,
            statusMsg.message_id,
            'تعذر تجهيز ملف الفيديو للرفع المباشر. يمكنك تشغيله عبر المشغل المباشر:',
            kb
          );
        } finally {
          await downloaded?.cleanup().catch(() => undefined);
        }
        return;
      }

      // Direct AI chat controls: chat|...
      if (action === 'chat') {
        const sub = parts[1];
        if (sub === 'start') {
          await this.sendDirectChatIntro(ctx, msg.chat.id, userKey);
          return;
        }
        if (sub === 'stop') {
          aiChat.stop(userKey);
          await ctx.reply('تم إغلاق المحادثة المباشرة والعودة للوضع العادي (البحث وفتح المواقع).', {
            reply_markup: this.buildMainMenuKeyboard(),
          });
          return;
        }
        if (sub === 'clear') {
          aiChat.clear(userKey);
          aiChat.start(userKey);
          await ctx.reply('تم مسح سجل المحادثة المباشرة. اكتب سؤالك الجديد الآن.', {
            reply_markup: this.buildChatControlKeyboard(),
          });
          return;
        }
        if (sub === 'export') {
          const count = docSessions.getAllCapturedBlocks(userKey).length || aiChat.getHistory(userKey).length;
          await ctx.reply(
            count > 0
              ? `<b>📥 تصدير كل النصوص (${count} عنصر)</b>\nاختر صيغة الملف المطلوب:`
              : '<b>📥 تصدير كل النصوص</b>\nلا توجد نصوص محفوظة بعد — أعد توجيه أو الصق النصوص هنا ثم اختر الصيغة:',
            {
              parse_mode: 'HTML',
              reply_markup: this.buildChatExportFormatKeyboard(),
            }
          );
          return;
        }
        if (sub === 'exfmt') {
          const rawFmt = parts[2];
          const fmt: ChatFileFormat = rawFmt === 'pdf' || rawFmt === 'txt' ? rawFmt : 'docx';
          try {
            await this.exportAllCapturedTextsToFile(ctx, msg.chat.id, userKey, fmt);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'تعذر تصدير النصوص إلى ملف حالياً.';
            await ctx.reply(errMsg, { reply_markup: this.buildChatControlKeyboard() });
          }
          return;
        }
      }

      // Main menu shortcut actions: cmd|...
      if (action === 'cmd') {
        const subCmd = parts[1];
        if (subCmd === 'tr') {
          const userId = ctx.from?.id;
          if (!userId) return;
          const next = !this.getPreferTranslated(userId);
          this.setPreferTranslated(userId, next);
          await ctx.reply(
            next
              ? 'تم <b>تفعيل</b> أولوية النسخ المترجمة تلقائياً في نتائج البحث.'
              : 'تم <b>إيقاف</b> أولوية النسخ المترجمة (ترتيب عام).',
            { parse_mode: 'HTML' }
          );
          return;
        }
        if (subCmd === 'menu') {
          await ctx.reply('<b>🏠 القائمة الرئيسية — اختر الوظيفة المطلوبة:</b>', {
            parse_mode: 'HTML',
            reply_markup: this.buildMainMenuKeyboard(),
          });
          return;
        }
        if (subCmd === 'pdf' || subCmd === 'word') {
          aiChat.stop(userKey);
          docSessions.startSelection(userKey);
          const hint =
            subCmd === 'pdf'
              ? 'أرسل أو أعد توجيه النصوص التي تريد تحويلها إلى ملف PDF ثم اضغط موافقة وتحويل.'
              : 'أرسل أو أعد توجيه النصوص التي تريد تحويلها إلى ملف Word ثم اضغط موافقة وتحويل.';
          await this.sendFreshSelectionMessage(ctx, msg.chat.id, userKey, hint);
          return;
        }
        if (subCmd === 'ocr') {
          await sendOcrGuide(ctx);
          return;
        }
        if (subCmd === 'search') {
          await sendSearchGuide(ctx);
          return;
        }
        if (subCmd === 'privacy') {
          const userId = ctx.from?.id;
          if (!userId) return;
          await this.sendPrivacyStatus(ctx, userId);
          return;
        }
      }

      // Interactive document selection controls: ds|...
      if (action === 'ds') {
        const sub = parts[1];
        if (sub === 'new') {
          aiChat.stop(userKey);
          docSessions.startSelection(userKey);
          await this.sendFreshSelectionMessage(ctx, msg.chat.id, userKey);
          return;
        }
        if (sub === 'start') {
          aiChat.stop(userKey);
          docSessions.startSelection(userKey);
          const payload = this.buildDocSelectionPayload(userKey, 0);
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
          return;
        }
        if (sub === 'stop') {
          docSessions.stopSelection(userKey);
          const payload = this.buildDocSelectionPayload(
            userKey,
            0,
            'تم إغلاق وضع التحديد. عاد البوت الآن للبحث العادي عن الفيديو.'
          );
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
          return;
        }
        if (sub === 'open') {
          const page = Number.parseInt(parts[2] ?? '0', 10) || 0;
          const payload = this.buildDocSelectionPayload(userKey, page);
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
          return;
        }
        if (sub === 'add' && parts[2]) {
          const snippet = docSessions.getRecentById(userKey, parts[2]);
          if (!snippet) {
            await ctx.reply('انتهت صلاحية هذا النص. أعد إرسال الصورة أو الملف ثم أضفه للتحديد.');
            return;
          }
          docSessions.startSelection(userKey);
          docSessions.addText(userKey, snippet.text, snippet.label, true, snippet.id);
          await this.sendFreshSelectionMessage(ctx, msg.chat.id, userKey, 'تمت إضافة النص إلى قائمة التحديد.');
          return;
        }
        if ((sub === 'qdocx' || sub === 'qpdf') && parts[2]) {
          const snippet = docSessions.getRecentById(userKey, parts[2]);
          if (!snippet) {
            await ctx.reply('انتهت صلاحية هذا النص. أعد إرسال الصورة أو الملف لتحويله.');
            return;
          }
          const fmt: DocExportFormat = sub === 'qdocx' ? 'docx' : 'pdf';
          try {
            await this.exportBlocksToChat(
              ctx,
              msg.chat.id,
              [{ label: snippet.label, text: snippet.text }],
              fmt,
              { title: snippet.label }
            );
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'تعذر تحويل النص إلى ملف حالياً.';
            await ctx.reply(errMsg);
          }
          return;
        }
      }

      // Toggle individual snippet checkbox: dst|<snippetId>|<page>
      if (action === 'dst' && parts[1]) {
        const page = Number.parseInt(parts[2] ?? '0', 10) || 0;
        docSessions.toggleItemById(userKey, parts[1]);
        const payload = this.buildDocSelectionPayload(userKey, page);
        await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
        return;
      }

      // Paginate selection list: dsp|<page>
      if (action === 'dsp') {
        const page = Number.parseInt(parts[1] ?? '0', 10) || 0;
        const payload = this.buildDocSelectionPayload(userKey, page);
        await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
        return;
      }

      // Select all / deselect all: dsa|<1|0>|<page>
      if (action === 'dsa') {
        const page = Number.parseInt(parts[2] ?? '0', 10) || 0;
        docSessions.setAllSelected(userKey, parts[1] === '1');
        const payload = this.buildDocSelectionPayload(userKey, page);
        await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
        return;
      }

      // Remove last or clear all: dsr|<last|all>[|<page>]
      if (action === 'dsr') {
        if (parts[1] === 'all') {
          docSessions.clearSession(userKey);
          docSessions.startSelection(userKey);
          // Clear pre-loaded recents inside this fresh clear action
          const session = docSessions.getSession(userKey);
          if (session) session.items = [];
          const payload = this.buildDocSelectionPayload(userKey, 0, 'تم مسح جميع النصوص من القائمة.');
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
          return;
        }
        const page = Number.parseInt(parts[2] ?? '0', 10) || 0;
        docSessions.removeLast(userKey);
        const payload = this.buildDocSelectionPayload(userKey, page);
        await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
        return;
      }

      // Approve selection -> choose Word or PDF: dsm|fmt
      if (action === 'dsm' && parts[1] === 'fmt') {
        const selected = docSessions.getSelectedEntries(userKey);
        if (selected.length === 0) {
          const payload = this.buildDocSelectionPayload(
            userKey,
            0,
            'يرجى تحديد نص واحد على الأقل قبل الموافقة والتحويل.'
          );
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
          return;
        }
        const totalChars = selected.reduce((sum, it) => sum + it.text.length, 0);
        const fmtPayload = this.buildDocFormatPayload(selected.length, totalChars);
        await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, fmtPayload.text, fmtPayload.keyboard);
        return;
      }

      // Execute Word / PDF / Both export: dexp|<docx|pdf|both>
      if (action === 'dexp') {
        const mode = parts[1];
        if (mode !== 'docx' && mode !== 'pdf' && mode !== 'both') return;
        const selected = docSessions.getSelectedEntries(userKey);
        if (selected.length === 0) {
          const payload = this.buildDocSelectionPayload(
            userKey,
            0,
            'انتهت صلاحية القائمة أو لا توجد نصوص محددة. حدد نصوصاً ثم أعد المحاولة.'
          );
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, payload.text, payload.keyboard);
          return;
        }
        docSessions.stopSelection(userKey);
        const afterKb = new InlineKeyboard()
          .text('تعديل التحديد أو صيغة أخرى', 'ds|open|0')
          .row()
          .text('مسح القائمة وبدء جديد', 'dsr|all');
        try {
          await this.exportBlocksToChat(
            ctx,
            msg.chat.id,
            selected.map((it) => ({ label: it.label, text: it.text })),
            mode,
            {
              statusMessageId: msg.message_id,
              title: selected.length === 1 ? selected[0].label : 'النصوص المحددة',
              afterExportKeyboard: afterKb,
            }
          );
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'تعذر إنشاء الملف حالياً. يرجى المحاولة مرة أخرى.';
          await this.safeEditHtml(ctx, msg.chat.id, msg.message_id, escapeHtml(errMsg), afterKb);
        }
        return;
      }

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
        const isPhotoMsg = Boolean(msg.photo?.length || msg.caption !== undefined);
        let statusMsgId = msg.message_id;
        if (isPhotoMsg) {
          const sent = await ctx.reply(
            `جاري التحميل بالجودة <b>${qLabel}</b>…\n<code>${escapeHtml(item.title.slice(0, 100))}</code>`,
            { parse_mode: 'HTML' }
          );
          statusMsgId = sent.message_id;
        } else {
          await this.safeEditHtml(
            ctx,
            msg.chat.id,
            statusMsgId,
            `جاري التحميل بالجودة <b>${qLabel}</b>…\n<code>${escapeHtml(item.title.slice(0, 100))}</code>`
          );
        }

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
              statusMsgId,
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
          await ctx.api.deleteMessage(msg.chat.id, statusMsgId).catch(() => undefined);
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
            statusMsgId,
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
