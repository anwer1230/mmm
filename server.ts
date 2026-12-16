import './server/config.ts';
import express from 'express';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { mediaCache, toPublicVideoItem } from './server/cache.ts';
import {
  getAccessCode,
  getAllowDirectFallback,
  getPrivacyModeDefault,
  isEnvFilePresent,
  isTelegramUserAllowed,
  loadEnvFile,
} from './server/config.ts';
import {
  detectEngines,
  downloadItemFile,
  extractUrl,
  inferMediaKindFromContentType,
  resolveStreamForItem,
} from './server/extractor.ts';
import {
  getPrivacyRuntimeStatus,
  maskIpAddress,
  recordProxyProbe,
  redactSecretsInText,
} from './server/proxy.ts';
import { normalizeSiteOrUrl, parseSmartInput } from './server/queryUtils.ts';
import { searchVideosSmart } from './server/search.ts';
import {
  SAFE_RANGE_REGEX,
  UrlValidationError,
  assertSafePublicUrl,
  createRateLimiter,
  isValidId,
  parseHttpUrlSyntax,
  readLimitedBuffer,
  readLimitedText,
  safeFetch,
  signProxyToken,
  signSessionToken,
  verifyAccessCode,
  verifyProxyToken,
  verifySessionToken,
  verifyTelegramInitData,
} from './server/security.ts';
import { telegramBot } from './server/telegramBot.ts';

loadEnvFile();

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

const extractSchema = z.object({
  url: z.string().trim().min(3).max(4096),
});

const searchSchema = z.object({
  query: z.string().trim().min(1).max(300),
  siteDomain: z.string().trim().max(255).optional(),
  sourceUrl: z.string().trim().max(4096).optional(),
  preferTranslated: z.boolean().optional(),
});

const resolveInputSchema = z.object({
  input: z.string().trim().min(1).max(4096),
  preferTranslated: z.boolean().optional(),
});

const qualitySchema = z.enum(['medium', 'high']);

function rewriteHlsPlaylist(content: string, playlistUrl: string, referer: string): string {
  const toProxied = (rawRef: string): string => {
    try {
      const resolved = new URL(rawRef, playlistUrl);
      parseHttpUrlSyntax(resolved.toString());
      const token = signProxyToken(resolved.toString(), referer || playlistUrl, 30 * 60 * 1000, 'hls');
      return `/api/hls-proxy?t=${encodeURIComponent(token)}`;
    } catch {
      return rawRef;
    }
  };

  return content
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." attributes inside tags like #EXT-X-KEY or #EXT-X-MEDIA
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${toProxied(uri)}"`);
      }
      return toProxied(trimmed);
    })
    .join('\n');
}

function safeMediaContentType(rawHeader: string | null): string {
  if (!rawHeader) return 'application/octet-stream';
  const base = rawHeader.toLowerCase().split(';')[0].trim();
  if (
    base.startsWith('video/') ||
    base.startsWith('audio/') ||
    base === 'application/vnd.apple.mpegurl' ||
    base === 'application/x-mpegurl' ||
    base === 'application/dash+xml' ||
    base === 'application/octet-stream'
  ) {
    return base;
  }
  return 'application/octet-stream';
}

async function streamUpstreamMedia(
  req: express.Request,
  res: express.Response,
  targetUrl: string,
  referer = ''
): Promise<void> {
  const safeTarget = (await assertSafePublicUrl(targetUrl)).toString();
  const headers: Record<string, string> = {};
  const range = req.header('range');
  if (range && SAFE_RANGE_REGEX.test(range.trim())) {
    headers.Range = range.trim();
  }
  if (referer) {
    try {
      parseHttpUrlSyntax(referer);
      headers.Referer = referer;
    } catch {
      // Skip unsafe referer
    }
  }

  const controller = new AbortController();
  res.on('close', () => controller.abort());

  const { response, finalUrl, viaProxy } = await safeFetch(safeTarget, {
    method: 'GET',
    headers,
    timeoutMs: 25_000,
    signal: controller.signal,
  });

  if (!response.ok && response.status !== 206) {
    await response.body?.cancel().catch(() => undefined);
    res.status(response.status === 404 ? 404 : 502).json({
      error: 'تعذر جلب البث من المصدر الأصلي.',
    });
    return;
  }

  const ctHeader = response.headers.get('content-type');
  const isHls =
    inferMediaKindFromContentType(ctHeader) === 'hls' || /\.m3u8(\?|$)/i.test(finalUrl);

  if (isHls) {
    const manifest = await readLimitedText(response, 1_000_000);
    const rewritten = rewriteHlsPlaylist(manifest, finalUrl, referer || finalUrl);
    res.status(200);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Anwer-Route', viaProxy ? 'server-proxy' : 'server-relay');
    res.send(rewritten);
    return;
  }

  res.status(response.status);
  res.setHeader('Content-Type', safeMediaContentType(ctHeader));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Anwer-Route', viaProxy ? 'server-proxy' : 'server-relay');
  res.setHeader('Cache-Control', 'private, max-age=300');

  const contentLength = response.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength)) {
    res.setHeader('Content-Length', contentLength);
  }
  const contentRange = response.headers.get('content-range');
  if (contentRange && /^bytes\s+\d+-\d+\/(\d+|\*)$/.test(contentRange)) {
    res.setHeader('Content-Range', contentRange);
  }

  if (!response.body) {
    res.end();
    return;
  }

  try {
    await pipeline(Readable.fromWeb(response.body as never), res);
  } catch {
    // Client aborted mid-stream
    if (!res.headersSent) {
      res.status(502).end();
    } else {
      res.end();
    }
  }
}

async function bootstrap(): Promise<void> {
  await detectEngines();

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(express.json({ limit: '64kb' }));

  const extractLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 30,
    message: 'تم تجاوز عدد محاولات الفحص المسموحة في الدقيقة. انتظر قليلاً ثم أعد المحاولة.',
  });

  const downloadLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 12,
    message: 'تم تجاوز عدد طلبات التحميل في الدقيقة. يرجى الانتظار قليلاً.',
  });

  const thumbLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 180,
    message: 'تم تجاوز عدد طلبات الصور المصغّرة المسموحة.',
  });

  const authLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 15,
    message: 'عدد محاولات التحقق كبير جداً. يرجى الانتظار دقيقة واحدة.',
  });

  const probeLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 10,
    message: 'تم تجاوز عدد محاولات فحص الاتصال في الدقيقة.',
  });

  const extractBearerSession = (req: express.Request) => {
    const authHeader = req.header('authorization') ?? '';
    if (!authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    return verifySessionToken(token);
  };

  const requireApiAuth: express.RequestHandler = (req, res, next) => {
    const accessCode = getAccessCode();
    if (!accessCode) {
      next();
      return;
    }
    const session = extractBearerSession(req);
    if (!session) {
      res.status(401).json({ error: 'يلزم إدخال رمز الدخول للوصول إلى هذه الخدمة.' });
      return;
    }
    next();
  };

  const loginSchema = z.object({ code: z.string().min(1).max(256) });
  const tgAuthSchema = z.object({ initData: z.string().min(10).max(8192) });

  // Health & public auth/privacy bootstrap status (never exposes secrets)
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/auth/status', (req, res) => {
    const requiresAuth = getAccessCode() !== null;
    const authenticated = !requiresAuth || extractBearerSession(req) !== null;
    const privacy = getPrivacyRuntimeStatus();
    res.json({
      requiresAuth,
      authenticated,
      privacy: {
        defaultEnabled: getPrivacyModeDefault(),
        allowDirectFallback: getAllowDirectFallback(),
        proxyConfigured: privacy.proxyConfigured,
        proxyCount: privacy.proxyCount,
        envFileLoaded: isEnvFilePresent(),
      },
    });
  });

  app.post('/api/auth/login', authLimiter, (req, res) => {
    const configured = getAccessCode();
    if (!configured) {
      res.json({ token: signSessionToken({ role: 'owner' }) });
      return;
    }
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success || !verifyAccessCode(parsed.data.code, configured)) {
      res.status(401).json({ error: 'رمز الدخول غير صحيح.' });
      return;
    }
    res.json({ token: signSessionToken({ role: 'owner' }) });
  });

  app.post('/api/auth/telegram', authLimiter, (req, res) => {
    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
    if (!botToken) {
      res.status(400).json({ error: 'توكن البوت غير مهيأ على الخادم.' });
      return;
    }
    const parsed = tgAuthSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'بيانات جلسة تيليجرام غير صالحة.' });
      return;
    }
    const verified = verifyTelegramInitData(parsed.data.initData, botToken);
    if (!verified || !isTelegramUserAllowed(verified.userId)) {
      res.status(403).json({ error: 'تعذر التحقق من صلاحية جلسة تيليجرام.' });
      return;
    }
    res.json({ token: signSessionToken({ role: 'telegram', userId: verified.userId }) });
  });

  app.get('/api/bot/status', requireApiAuth, (_req, res) => {
    res.json(telegramBot.getStatus());
  });

  // Safe outbound exit-route connectivity probe (never reveals proxy host/credentials)
  app.post('/api/proxy/check', requireApiAuth, probeLimiter, async (_req, res) => {
    const started = Date.now();
    try {
      const { response, viaProxy, proxyLabel } = await safeFetch('https://api.ipify.org?format=json', {
        method: 'GET',
        timeoutMs: 9_000,
      });
      const latencyMs = Date.now() - started;
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        recordProxyProbe({ ok: false, latencyMs, viaProxy, label: proxyLabel });
        res.status(502).json({ ok: false, viaProxy, latencyMs, error: 'تعذر فحص عنوان الخروج حالياً.' });
        return;
      }
      const text = await readLimitedText(response, 4096);
      const parsed = JSON.parse(text) as { ip?: unknown };
      const rawIp = typeof parsed.ip === 'string' ? parsed.ip.trim() : '';
      const hasLock = getAccessCode() !== null;
      const exitIp = rawIp ? (hasLock ? rawIp : maskIpAddress(rawIp)) : null;
      recordProxyProbe({ ok: true, latencyMs, viaProxy, label: proxyLabel });
      res.json({
        ok: true,
        viaProxy,
        proxyLabel,
        latencyMs,
        exitIp,
        masked: !hasLock,
      });
    } catch (err) {
      const latencyMs = Date.now() - started;
      const privacy = getPrivacyRuntimeStatus();
      recordProxyProbe({ ok: false, latencyMs, viaProxy: privacy.proxyConfigured, label: privacy.activeProxyLabel });
      console.warn('[api/proxy/check] failed:', redactSecretsInText(err instanceof Error ? err.message : 'unknown'));
      res.status(502).json({
        ok: false,
        viaProxy: privacy.proxyConfigured,
        latencyMs,
        error: 'تعذر الوصول إلى خادم الفحص عبر المسار الحالي. تحقق من صحة رابط البروكسي في المتغيرات البيئية.',
      });
    }
  });

  // Telegram webhook receiver (secret-token verified inside middleware)
  app.post('/api/telegram/webhook', telegramBot.getWebhookMiddleware());

  // Unified smart input resolver (URL, bare domain, URL+query, site:domain query, query | domain, or plain-text search)
  app.post('/api/resolve', requireApiAuth, extractLimiter, async (req, res) => {
    const parsedBody = resolveInputSchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.status(400).json({ error: 'يرجى إدخال اسم مقطع أو رابط أو عنوان موقع.' });
      return;
    }

    const preferTranslated = parsedBody.data.preferTranslated !== false;
    const routed = parseSmartInput(parsedBody.data.input);

    try {
      if (routed.kind === 'url') {
        const result = await extractUrl(routed.url);
        res.json(result);
        return;
      }
      if (routed.kind === 'site-search') {
        const result = await searchVideosSmart({
          query: routed.query,
          siteDomain: routed.siteDomain,
          sourceUrl: routed.sourceUrl,
          preferTranslated,
        });
        res.json(result);
        return;
      }
      const result = await searchVideosSmart({
        query: routed.query,
        preferTranslated,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof UrlValidationError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      console.error('[api/resolve] error:', redactSecretsInText(err instanceof Error ? err.message : 'unknown'));
      res.status(502).json({ error: 'حدث خطأ أثناء تنفيذ البحث أو فحص الرابط.' });
    }
  });

  // Direct smart search endpoint (all-web or site-scoped)
  app.post('/api/search', requireApiAuth, extractLimiter, async (req, res) => {
    const parsedBody = searchSchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.status(400).json({ error: 'يرجى إدخال عبارة بحث صالحة.' });
      return;
    }
    try {
      const result = await searchVideosSmart(parsedBody.data);
      res.json(result);
    } catch (err) {
      if (err instanceof UrlValidationError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      console.error('[api/search] error:', redactSecretsInText(err instanceof Error ? err.message : 'unknown'));
      res.status(502).json({ error: 'تعذر إتمام البحث حالياً. يرجى المحاولة مرة أخرى.' });
    }
  });

  // Extract single video, playlist, or webpage fallback from any HTTP(S) URL or bare domain
  app.post('/api/extract', requireApiAuth, extractLimiter, async (req, res) => {
    const parsedBody = extractSchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.status(400).json({ error: 'يرجى إرسال رابط صحيح أو عنوان موقع مثل example.com.' });
      return;
    }

    const bare = normalizeSiteOrUrl(parsedBody.data.url);
    const match = /https?:\/\/\S+/i.exec(parsedBody.data.url);
    const candidateUrl = bare ?? (match ? match[0] : parsedBody.data.url).replace(/[.,);\]>]+$/, '');

    try {
      const result = await extractUrl(candidateUrl);
      res.json(result);
    } catch (err) {
      if (err instanceof UrlValidationError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      console.error('[api/extract] error:', redactSecretsInText(err instanceof Error ? err.message : 'unknown'));
      res.status(502).json({ error: 'حدث خطأ أثناء فحص الرابط. يرجى المحاولة مرة أخرى.' });
    }
  });

  // Resolve and fetch a cached video item (for Mini App /watch?id=... and web player)
  app.get('/api/item/:id', requireApiAuth, async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) {
      res.status(400).json({ error: 'معرّف الفيديو غير صالح.' });
      return;
    }
    const item = mediaCache.getVideo(id);
    if (!item) {
      res.status(404).json({ error: 'انتهت صلاحية الجلسة أو لم يتم العثور على الفيديو. أعد إرسال الرابط.' });
      return;
    }
    const shouldResolve = req.query.resolve !== '0' && item.isVideo;
    const finalItem = shouldResolve ? await resolveStreamForItem(item) : item;
    res.json({ item: toPublicVideoItem(finalItem, true) });
  });

  // Fetch a cached playlist with all extracted items (for /watch?list=...)
  app.get('/api/playlist/:id', requireApiAuth, (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) {
      res.status(400).json({ error: 'معرّف القائمة غير صالح.' });
      return;
    }
    const playlist = mediaCache.getPlaylist(id);
    if (!playlist) {
      res.status(404).json({ error: 'انتهت صلاحية القائمة. أعد إرسال رابط الموقع.' });
      return;
    }
    const items = mediaCache.getPlaylistItems(playlist).map((it) => toPublicVideoItem(it, false));
    const siteItem = playlist.siteItemId ? mediaCache.getVideo(playlist.siteItemId) : null;
    res.json({
      playlist: {
        id: playlist.id,
        title: playlist.title,
        sourceUrl: playlist.sourceUrl,
        host: playlist.host,
        method: playlist.method,
        totalCount: items.length,
        siteItem: siteItem ? toPublicVideoItem(siteItem, true) : undefined,
        searchMeta: playlist.searchMeta,
        items,
      },
    });
  });

  // Safe Range-capable streaming proxy for cached items (accepts Bearer or signed ?t= media token when locked)
  app.get('/api/stream/:id', async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) {
      res.status(400).json({ error: 'معرّف غير صالح.' });
      return;
    }
    if (getAccessCode() !== null && !extractBearerSession(req)) {
      const token = typeof req.query.t === 'string' ? req.query.t : '';
      const verified = verifyProxyToken(token, 'media');
      if (!verified || verified.url !== `item:${id}`) {
        res.status(401).json({ error: 'رمز البث غير صالح أو منتهي الصلاحية.' });
        return;
      }
    }
    const item = mediaCache.getVideo(id);
    if (!item || !item.isVideo) {
      res.status(404).json({ error: 'الفيديو غير متاح للبث المباشر.' });
      return;
    }
    try {
      const resolved = await resolveStreamForItem(item);
      const target = resolved.streamUrl || resolved.url;
      await streamUpstreamMedia(req, res, target, resolved.referer || resolved.url);
    } catch (err) {
      if (err instanceof UrlValidationError) {
        if (!res.headersSent) res.status(err.statusCode).json({ error: err.message });
        return;
      }
      if (!res.headersSent) res.status(502).json({ error: 'تعذر بدء البث المباشر لهذا الفيديو.' });
    }
  });

  // Signed HLS segment / nested-manifest proxy (cannot be used as an open proxy)
  app.get('/api/hls-proxy', async (req, res) => {
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    const verified = verifyProxyToken(token, 'hls');
    if (!verified) {
      res.status(403).json({ error: 'رمز البث غير صالح أو منتهي الصلاحية.' });
      return;
    }
    try {
      await streamUpstreamMedia(req, res, verified.url, verified.referer);
    } catch (err) {
      if (err instanceof UrlValidationError) {
        if (!res.headersSent) res.status(err.statusCode).json({ error: err.message });
        return;
      }
      if (!res.headersSent) res.status(502).json({ error: 'تعذر تحميل مقطع البث.' });
    }
  });

  // Signed thumbnail proxy so search/playlist previews never reveal the user's device IP
  app.get('/api/thumb-proxy', thumbLimiter, async (req, res) => {
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    const verified = verifyProxyToken(token, 'thumb');
    if (!verified) {
      res.status(403).json({ error: 'رمز الصورة غير صالح أو منتهي الصلاحية.' });
      return;
    }
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const headers: Record<string, string> = {
        Accept: 'image/avif,image/webp,image/apng,image/jpeg,image/png,*/*;q=0.5',
      };
      if (verified.referer) {
        try {
          parseHttpUrlSyntax(verified.referer);
          headers.Referer = verified.referer;
        } catch {
          // Skip unsafe referer
        }
      }
      const { response, viaProxy } = await safeFetch(verified.url, {
        method: 'GET',
        headers,
        timeoutMs: 10_000,
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        res.status(404).end();
        return;
      }
      const rawCt = (response.headers.get('content-type') ?? '').toLowerCase().split(';')[0].trim();
      if (!rawCt.startsWith('image/') || rawCt === 'image/svg+xml') {
        await response.body?.cancel().catch(() => undefined);
        res.status(415).end();
        return;
      }
      const buf = await readLimitedBuffer(response, 5_000_000);
      if (!buf) {
        res.status(413).end();
        return;
      }
      res.status(200);
      res.setHeader('Content-Type', rawCt);
      res.setHeader('Content-Length', String(buf.byteLength));
      res.setHeader('Cache-Control', 'private, max-age=1800');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Anwer-Route', viaProxy ? 'server-proxy' : 'server-relay');
      res.send(buf);
    } catch {
      if (!res.headersSent) res.status(502).end();
    }
  });

  // Download strictly in medium (<=480p) or high (<=1080p) quality only
  app.get('/api/download/:id', downloadLimiter, async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) {
      res.status(400).json({ error: 'معرّف الفيديو غير صالح.' });
      return;
    }
    if (getAccessCode() !== null && !extractBearerSession(req)) {
      const token = typeof req.query.t === 'string' ? req.query.t : '';
      const verified = verifyProxyToken(token, 'media');
      if (!verified || verified.url !== `item:${id}`) {
        res.status(401).json({ error: 'يلزم إدخال رمز الدخول لتحميل هذا الملف.' });
        return;
      }
    }
    const qParsed = qualitySchema.safeParse(req.query.quality);
    if (!qParsed.success) {
      res.status(400).json({ error: 'يجب تحديد الجودة: medium (متوسطة) أو high (عالية) فقط.' });
      return;
    }
    const item = mediaCache.getVideo(id);
    if (!item) {
      res.status(404).json({ error: 'انتهت صلاحية الجلسة. أعد فحص الرابط ثم حاول التحميل.' });
      return;
    }

    let result: Awaited<ReturnType<typeof downloadItemFile>> | null = null;
    try {
      result = await downloadItemFile(item, qParsed.data, { forTelegram: false });
      const asciiFallback = result.filename.replace(/[^\x20-\x7E]/g, '_') || 'video.mp4';
      const encodedUtf8 = encodeURIComponent(result.filename);

      res.setHeader('Content-Type', result.mimeType);
      res.setHeader('Content-Length', String(result.fileSizeBytes));
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');

      await pipeline(createReadStream(result.filePath), res);
    } catch (err) {
      if (!res.headersSent) {
        const status = err instanceof UrlValidationError ? err.statusCode : 502;
        const message = err instanceof Error ? err.message : 'تعذر تحميل هذا الملف.';
        res.status(status).json({ error: message });
      } else {
        res.end();
      }
    } finally {
      if (result) await result.cleanup();
    }
  });

  // Return JSON 404 for unmatched /api/* routes in both dev and production
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint not found.' });
  });

  // Serve Vite dev middleware or built dist/ assets
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, { index: false }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Endpoint not found.' });
        return;
      }
      const indexFile = path.resolve(distDir, 'index.html');
      if (existsSync(indexFile)) {
        res.sendFile(indexFile);
        return;
      }
      next();
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    const info = telegramBot.getStatus();
    console.log(
      `[server] listening on http://0.0.0.0:${PORT} (envFile=${info.privacy.envFileLoaded}, yt-dlp=${info.engines.ytdlpVersion ?? 'missing'}, ffmpeg=${info.engines.ffmpegAvailable}, proxy=${info.privacy.proxyConfigured ? info.privacy.proxyCount : 0}, lock=${info.privacy.accessCodeEnabled})`
    );
  });

  // Start Telegram bot in background if TELEGRAM_BOT_TOKEN is configured
  void telegramBot.start();

  const shutdown = async () => {
    await telegramBot.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void bootstrap();
