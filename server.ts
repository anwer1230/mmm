import 'dotenv/config';
import express from 'express';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { mediaCache, toPublicVideoItem } from './server/cache.ts';
import {
  detectEngines,
  downloadItemFile,
  extractUrl,
  inferMediaKindFromContentType,
  resolveStreamForItem,
} from './server/extractor.ts';
import { normalizeSiteOrUrl, parseSmartInput } from './server/queryUtils.ts';
import { searchVideosSmart } from './server/search.ts';
import {
  SAFE_RANGE_REGEX,
  UrlValidationError,
  assertSafePublicUrl,
  createRateLimiter,
  isValidId,
  parseHttpUrlSyntax,
  readLimitedText,
  safeFetch,
  signProxyToken,
  verifyProxyToken,
} from './server/security.ts';
import { telegramBot } from './server/telegramBot.ts';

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
      const token = signProxyToken(resolved.toString(), referer || playlistUrl);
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

  const { response, finalUrl } = await safeFetch(safeTarget, {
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
    res.send(rewritten);
    return;
  }

  res.status(response.status);
  res.setHeader('Content-Type', safeMediaContentType(ctHeader));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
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

  // Health & read-only bot status (never exposes secrets)
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/bot/status', (_req, res) => {
    res.json(telegramBot.getStatus());
  });

  // Telegram webhook receiver (secret-token verified inside middleware)
  app.post('/api/telegram/webhook', telegramBot.getWebhookMiddleware());

  // Unified smart input resolver (URL, bare domain, URL+query, site:domain query, query | domain, or plain-text search)
  app.post('/api/resolve', extractLimiter, async (req, res) => {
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
      console.error('[api/resolve] error:', err instanceof Error ? err.message : 'unknown');
      res.status(502).json({ error: 'حدث خطأ أثناء تنفيذ البحث أو فحص الرابط.' });
    }
  });

  // Direct smart search endpoint (all-web or site-scoped)
  app.post('/api/search', extractLimiter, async (req, res) => {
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
      console.error('[api/search] error:', err instanceof Error ? err.message : 'unknown');
      res.status(502).json({ error: 'تعذر إتمام البحث حالياً. يرجى المحاولة مرة أخرى.' });
    }
  });

  // Extract single video, playlist, or webpage fallback from any HTTP(S) URL or bare domain
  app.post('/api/extract', extractLimiter, async (req, res) => {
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
      console.error('[api/extract] error:', err instanceof Error ? err.message : 'unknown');
      res.status(502).json({ error: 'حدث خطأ أثناء فحص الرابط. يرجى المحاولة مرة أخرى.' });
    }
  });

  // Resolve and fetch a cached video item (for Mini App /watch?id=... and web player)
  app.get('/api/item/:id', async (req, res) => {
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
  app.get('/api/playlist/:id', (req, res) => {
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

  // Safe Range-capable streaming proxy for cached items
  app.get('/api/stream/:id', async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) {
      res.status(400).json({ error: 'معرّف غير صالح.' });
      return;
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
    const verified = verifyProxyToken(token);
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

  // Download strictly in medium (<=480p) or high (<=1080p) quality only
  app.get('/api/download/:id', downloadLimiter, async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) {
      res.status(400).json({ error: 'معرّف الفيديو غير صالح.' });
      return;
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
      `[server] listening on http://0.0.0.0:${PORT} (yt-dlp=${info.engines.ytdlpVersion ?? 'missing'}, ffmpeg=${info.engines.ffmpegAvailable})`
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
