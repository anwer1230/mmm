import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as cheerio from 'cheerio';
import { mediaCache, toPublicVideoItem } from './cache.ts';
import { getProxyStrict } from './config.ts';
import {
  areAllProxiesInCooldown,
  classifyProxyError,
  getActiveProxy,
  getHealthyProxy,
  getProxyPoolCount,
  hasOutboundProxyConfigured,
  markProxyFailure,
  markProxySuccess,
  redactSecretsInText,
} from './proxy.ts';
import {
  isTranslatedEntry,
  isTranslatedText,
  sanitizeAndFixTitle,
} from './queryUtils.ts';
import {
  DEFAULT_USER_AGENT,
  UrlValidationError,
  assertSafePublicUrl,
  parseHttpUrlSyntax,
  readLimitedText,
  resolveConfinedPath,
  safeFetch,
  sanitizeFilename,
} from './security.ts';
import type {
  ExtractResponse,
  ExtractionMethod,
  MediaKind,
  Quality,
  VideoItem,
} from './types.ts';

export const MAX_PLAYLIST_ITEMS = 150;
export const TELEGRAM_MAX_UPLOAD_MB = 49;
export const MAX_CONCURRENT_DOWNLOADS = 6;
const WEB_MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;
const TELEGRAM_MAX_DOWNLOAD_BYTES = 55 * 1024 * 1024;
const STREAM_CACHE_TTL_MS = 10 * 60 * 1000;
const DOWNLOAD_ROOT = path.resolve(os.tmpdir(), 'anwer-media-downloads');

const DIRECT_VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.m4v',
  '.webm',
  '.mkv',
  '.mov',
  '.avi',
  '.flv',
  '.ogv',
  '.3gp',
]);
const HLS_EXTENSIONS = new Set(['.m3u8', '.m3u']);
const DASH_EXTENSIONS = new Set(['.mpd']);

const EMBED_HOST_PATTERNS = [
  /(^|\.)youtube\.com$/i,
  /(^|\.)youtube-nocookie\.com$/i,
  /(^|\.)youtu\.be$/i,
  /(^|\.)vimeo\.com$/i,
  /(^|\.)dailymotion\.com$/i,
  /(^|\.)dai\.ly$/i,
  /(^|\.)streamable\.com$/i,
  /(^|\.)rumble\.com$/i,
  /(^|\.)twitch\.tv$/i,
  /(^|\.)archive\.org$/i,
  /(^|\.)ok\.ru$/i,
  /(^|\.)vk\.com$/i,
  /(^|\.)bitchute\.com$/i,
  /(^|\.)odysee\.com$/i,
  /(^|\.)wistia\.(com|net)$/i,
  /(^|\.)loom\.com$/i,
  /(^|\.)jwplatform\.com$/i,
  /(^|\.)brightcove\./i,
];

interface EngineState {
  ytdlpCmd: string | null;
  ytdlpPrefixArgs: string[];
  ytdlpVersion: string | null;
  ffmpegAvailable: boolean;
}

const engines: EngineState = {
  ytdlpCmd: null,
  ytdlpPrefixArgs: [],
  ytdlpVersion: null,
  ffmpegAvailable: false,
};

let activeDownloads = 0;

export function getEngineInfo(): {
  ytdlpAvailable: boolean;
  ytdlpVersion: string | null;
  ffmpegAvailable: boolean;
  activeDownloads: number;
} {
  return {
    ytdlpAvailable: engines.ytdlpCmd !== null,
    ytdlpVersion: engines.ytdlpVersion,
    ffmpegAvailable: engines.ffmpegAvailable,
    activeDownloads,
  };
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runCommand(
  cmd: string,
  args: string[],
  timeoutMs: number,
  maxStdoutBytes = 12 * 1024 * 1024
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let timedOut = false;
    let settled = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: redactSecretsInText(Buffer.concat(stderrChunks).toString('utf8')),
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, 2000).unref();
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutLen < maxStdoutBytes) {
        const slice = stdoutLen + chunk.length > maxStdoutBytes ? chunk.subarray(0, maxStdoutBytes - stdoutLen) : chunk;
        stdoutChunks.push(slice);
        stdoutLen += slice.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrLen < 256 * 1024) {
        stderrChunks.push(chunk);
        stderrLen += chunk.length;
      }
    });

    child.on('error', (err) => {
      stderrChunks.push(Buffer.from(err.message));
      finish(1);
    });

    child.on('close', (code) => finish(code));
  });
}

export async function detectEngines(): Promise<void> {
  const localZipApp = path.resolve(process.cwd(), 'bin', 'yt-dlp');
  const candidates: Array<{ cmd: string; prefix: string[] }> = [];

  if (process.env.YT_DLP_PATH?.trim()) {
    candidates.push({ cmd: process.env.YT_DLP_PATH.trim(), prefix: [] });
  }
  if (existsSync(localZipApp)) {
    candidates.push({ cmd: 'python3', prefix: [localZipApp] });
  }
  candidates.push({ cmd: 'yt-dlp', prefix: [] });
  candidates.push({ cmd: 'python3', prefix: ['-m', 'yt_dlp'] });

  for (const candidate of candidates) {
    const res = await runCommand(candidate.cmd, [...candidate.prefix, '--version'], 6000, 1024);
    if (res.code === 0 && res.stdout.trim()) {
      engines.ytdlpCmd = candidate.cmd;
      engines.ytdlpPrefixArgs = candidate.prefix;
      engines.ytdlpVersion = res.stdout.trim().split('\n')[0].trim();
      break;
    }
  }

  const ff = await runCommand('ffmpeg', ['-version'], 4000, 4096);
  engines.ffmpegAvailable = ff.code === 0;
  await fs.mkdir(DOWNLOAD_ROOT, { recursive: true, mode: 0o700 }).catch(() => undefined);
}

export function inferMediaKindFromUrl(rawUrl: string): MediaKind | null {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.toLowerCase();
    const ext = path.extname(pathname);
    if (ext === '.mp4' || ext === '.m4v') return 'mp4';
    if (HLS_EXTENSIONS.has(ext) || /\.m3u8(\?|$)/i.test(rawUrl)) return 'hls';
    if (DASH_EXTENSIONS.has(ext) || /\.mpd(\?|$)/i.test(rawUrl)) return 'dash';
    if (DIRECT_VIDEO_EXTENSIONS.has(ext)) return 'video';
    return null;
  } catch {
    return null;
  }
}

export function inferMediaKindFromContentType(contentType: string | null): MediaKind | null {
  if (!contentType) return null;
  const ct = contentType.toLowerCase().split(';')[0].trim();
  if (ct === 'video/mp4') return 'mp4';
  if (ct === 'application/vnd.apple.mpegurl' || ct === 'application/x-mpegurl' || ct === 'audio/mpegurl') {
    return 'hls';
  }
  if (ct === 'application/dash+xml') return 'dash';
  if (ct.startsWith('video/')) return 'video';
  return null;
}

function titleFromUrl(rawUrl: string, fallback = 'فيديو'): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (!last) return parsed.hostname.replace(/^www\./, '') || fallback;
    const decoded = decodeURIComponent(last).replace(/\.[^.]{2,5}$/, '').replace(/[-_+]+/g, ' ').trim();
    if (decoded.length >= 2 && decoded.length <= 120) return decoded;
    return parsed.hostname.replace(/^www\./, '') || fallback;
  } catch {
    return fallback;
  }
}

function safeThumbnailUrl(raw: unknown, baseUrl: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const resolved = new URL(raw.trim(), baseUrl);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      parseHttpUrlSyntax(resolved.toString());
      return resolved.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseIsoDuration(iso: string): number | undefined {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso.trim());
  if (!match) return undefined;
  const hours = Number(match[1] ?? 0);
  const mins = Number(match[2] ?? 0);
  const secs = Number(match[3] ?? 0);
  const total = hours * 3600 + mins * 60 + secs;
  return total > 0 ? total : undefined;
}

interface ScrapedCandidate {
  url: string;
  title: string;
  thumbnail?: string;
  durationSec?: number;
  mediaKind: MediaKind;
  isEmbed?: boolean;
  isPageCard?: boolean;
}

function scrapeHtmlVideos(pageUrl: string, html: string): { pageTitle: string; items: ScrapedCandidate[] } {
  const $ = cheerio.load(html);
  const pageTitle =
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('title').first().text().trim() ||
    titleFromUrl(pageUrl, 'صفحة ويب');
  const pageThumb = safeThumbnailUrl($('meta[property="og:image"]').attr('content'), pageUrl);

  const byUrl = new Map<string, ScrapedCandidate>();

  const add = (
    rawUrl: string | undefined,
    title: string | undefined,
    opts: { thumbnail?: string; durationSec?: number; mediaKind?: MediaKind; isEmbed?: boolean; isPageCard?: boolean } = {}
  ) => {
    if (!rawUrl) return;
    const cleaned = rawUrl.trim().replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (!cleaned || cleaned.startsWith('blob:') || cleaned.startsWith('data:') || cleaned.startsWith('javascript:')) {
      return;
    }
    let resolved: URL;
    try {
      resolved = new URL(cleaned, pageUrl);
      parseHttpUrlSyntax(resolved.toString());
    } catch {
      return;
    }
    const finalUrl = resolved.toString();
    const inferred =
      opts.mediaKind ??
      (opts.isPageCard ? 'webpage' : inferMediaKindFromUrl(finalUrl) ?? (opts.isEmbed ? 'embed' : 'video'));
    const cleanTitle = (title ?? '').replace(/\s+/g, ' ').trim().slice(0, 140) || titleFromUrl(finalUrl, `فيديو ${byUrl.size + 1}`);

    const existing = byUrl.get(finalUrl);
    if (existing) {
      if ((!existing.thumbnail && opts.thumbnail) || existing.title.startsWith('فيديو ')) {
        existing.thumbnail = existing.thumbnail ?? opts.thumbnail;
        if (cleanTitle && !cleanTitle.startsWith('فيديو ')) existing.title = cleanTitle;
      }
      return;
    }
    if (byUrl.size >= MAX_PLAYLIST_ITEMS) return;
    byUrl.set(finalUrl, {
      url: finalUrl,
      title: cleanTitle,
      thumbnail: opts.thumbnail ?? (opts.isPageCard ? undefined : pageThumb),
      durationSec: opts.durationSec,
      mediaKind: inferred,
      isEmbed: opts.isEmbed,
      isPageCard: opts.isPageCard,
    });
  };

  // 1. OpenGraph & Twitter video meta tags
  const metaSelectors = [
    'meta[property="og:video:secure_url"]',
    'meta[property="og:video:url"]',
    'meta[property="og:video"]',
    'meta[name="twitter:player:stream"]',
  ];
  for (const selector of metaSelectors) {
    $(selector).each((_, el) => {
      const content = $(el).attr('content');
      if (content) {
        const kind = inferMediaKindFromUrl(content);
        if (kind || /player|embed|video/i.test(content)) {
          add(content, pageTitle, { thumbnail: pageThumb, mediaKind: kind ?? 'embed', isEmbed: !kind });
        }
      }
    });
  }

  // 2. JSON-LD VideoObject structured data
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text();
    if (!raw || raw.length > 500_000) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const walk = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(walk);
          return;
        }
        const obj = node as Record<string, unknown>;
        const nodeType = String(obj['@type'] ?? '').toLowerCase();
        if (nodeType.includes('videoobject')) {
          const name = typeof obj.name === 'string' ? obj.name : pageTitle;
          const thumbRaw = Array.isArray(obj.thumbnailUrl) ? obj.thumbnailUrl[0] : obj.thumbnailUrl;
          const thumb = safeThumbnailUrl(thumbRaw, pageUrl);
          const durationSec = typeof obj.duration === 'string' ? parseIsoDuration(obj.duration) : undefined;
          if (typeof obj.contentUrl === 'string') {
            add(obj.contentUrl, name, { thumbnail: thumb, durationSec });
          } else if (typeof obj.embedUrl === 'string') {
            add(obj.embedUrl, name, { thumbnail: thumb, durationSec, mediaKind: 'embed', isEmbed: true });
          }
        }
        if (Array.isArray(obj['@graph'])) walk(obj['@graph']);
        if (Array.isArray(obj.itemListElement)) walk(obj.itemListElement);
        if (obj.item) walk(obj.item);
        if (obj.video) walk(obj.video);
      };
      walk(parsed);
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  });

  // 3. <video> and <source> tags
  $('video').each((idx, videoEl) => {
    const $v = $(videoEl);
    const poster = safeThumbnailUrl($v.attr('poster') || $v.attr('data-poster'), pageUrl);
    const vTitle =
      $v.attr('title') ||
      $v.attr('aria-label') ||
      $v.closest('figure').find('figcaption').first().text().trim() ||
      (idx === 0 ? pageTitle : `فيديو ${idx + 1}`);
    const directSrc = $v.attr('src') || $v.attr('data-src') || $v.attr('data-lazy-src');
    if (directSrc) {
      add(directSrc, vTitle, { thumbnail: poster });
    }
    const $sources = $v.find('source');
    $sources.each((__, srcEl) => {
      const $s = $(srcEl);
      const src = $s.attr('src') || $s.attr('data-src');
      if (!src) return;
      const kind = inferMediaKindFromContentType($s.attr('type') ?? null) ?? undefined;
      const rawLabel = $s.attr('label')?.trim();
      const extTag = path.extname(src.split('?')[0]).replace('.', '').toUpperCase();
      const suffix = rawLabel || ($sources.length > 1 && extTag ? extTag : '');
      const label = suffix ? `${vTitle} (${suffix})` : vTitle;
      add(src, label, { thumbnail: poster, mediaKind: kind });
    });
  });

  // Standalone <source> outside <video> (rare)
  $('source').each((_, srcEl) => {
    if ($(srcEl).closest('video, audio').length > 0) return;
    const src = $(srcEl).attr('src') || $(srcEl).attr('data-src');
    const kind = inferMediaKindFromContentType($(srcEl).attr('type') ?? null) ?? inferMediaKindFromUrl(src ?? '');
    if (src && kind) add(src, undefined, { mediaKind: kind });
  });

  // 4. Direct <a href> links to video files
  $('a[href]').each((_, aEl) => {
    const $a = $(aEl);
    const href = $a.attr('href');
    if (!href) return;
    const kind = inferMediaKindFromUrl(href.startsWith('http') ? href : `https://example.invalid/${href.replace(/^\/+/, '')}`);
    if (kind) {
      const text = $a.attr('title') || $a.text().trim() || titleFromUrl(href);
      const imgThumb = safeThumbnailUrl($a.find('img').first().attr('src'), pageUrl);
      add(href, text, { thumbnail: imgThumb, mediaKind: kind });
    }
  });

  // 5. Known video embed iframes
  $('iframe[src], iframe[data-src]').each((idx, el) => {
    const $f = $(el);
    const src = $f.attr('src') || $f.attr('data-src');
    if (!src) return;
    try {
      const resolved = new URL(src, pageUrl);
      const host = resolved.hostname.toLowerCase();
      const isKnownEmbed = EMBED_HOST_PATTERNS.some((re) => re.test(host));
      const looksLikeVideoEmbed =
        /\/(embed|player|video|stream|watch)\b/i.test(resolved.pathname) ||
        /(embed|player|video|stream|watch)/i.test(resolved.toString());
      if (isKnownEmbed || looksLikeVideoEmbed) {
        const title = $f.attr('title') || $f.attr('aria-label') || `${pageTitle} (${idx + 1})`;
        add(resolved.toString(), title, { mediaKind: 'embed', isEmbed: true });
      }
    } catch {
      // Ignore invalid iframe src
    }
  });

  // 6. Regex scan across HTML & escaped JSON strings for media URLs
  const unescaped = html.replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
  const mediaRegex = /https?:\/\/[^\s"'<>\\`(){}[\]]+?(?:\.mp4|\.m3u8|\.webm|\.mpd|\.m4v|\.mov)(?:\?[^\s"'<>\\`(){}[\]]*)?/gi;
  let match: RegExpExecArray | null;
  let regexCount = 0;
  while ((match = mediaRegex.exec(unescaped)) !== null && regexCount < 80) {
    regexCount += 1;
    const candidateUrl = match[0].replace(/[),.;]+$/, '');
    add(candidateUrl, titleFromUrl(candidateUrl, `رابط فيديو مباشر ${byUrl.size + 1}`));
  }

  // 7. Linked video/media page cards (so browsing a video website lists its clickable items)
  if (byUrl.size < 5) {
    let pageHost = '';
    try {
      pageHost = new URL(pageUrl).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      pageHost = '';
    }
    const VIDEO_PATH_RE = /\/(watch|video|videos|video\d+|v|movie|movies|film|films|episode|episodes|series|clip|clips|reel|shorts|play|embed|details|anime|show)\b/i;
    const IGNORE_PATH_RE = /\/(login|signin|sign-in|signup|sign-up|register|logout|account|profile|settings|privacy|terms|tos|dmca|about|contact|help|faq|support|cookie|cookies|legal|advertise|ads|careers|pricing|subscribe|cart|checkout|tag|tags|category|categories|page)\b/i;
    let cardCount = 0;

    $('a[href]').each((_, aEl) => {
      if (cardCount >= 40 || byUrl.size >= MAX_PLAYLIST_ITEMS) return;
      const $a = $(aEl);
      if ($a.closest('nav, footer').length > 0) return;
      const href = ($a.attr('href') || '').trim();
      if (!href || href.startsWith('#') || href.startsWith('javascript:') || href.startsWith('mailto:')) return;

      let resolved: URL;
      try {
        resolved = new URL(href, pageUrl);
        if (resolved.toString() === pageUrl) return;
        parseHttpUrlSyntax(resolved.toString());
      } catch {
        return;
      }
      const pathname = resolved.pathname.toLowerCase();
      if (pathname === '/' || pathname.length < 3 || IGNORE_PATH_RE.test(pathname)) return;
      if (/\.(css|js|json|xml|png|jpe?g|gif|webp|svg|ico|pdf|zip|woff2?)$/i.test(pathname)) return;

      const $img = $a.find('img').first();
      const hasImg = $img.length > 0;
      const rawThumb =
        $img.attr('data-src') ||
        $img.attr('data-lazy-src') ||
        $img.attr('data-original') ||
        $img.attr('data-thumb_url') ||
        $img.attr('src');
      const thumb = safeThumbnailUrl(rawThumb, pageUrl);
      const isSameSite = pageHost && resolved.hostname.toLowerCase().replace(/^www\./, '').endsWith(pageHost);
      const looksLikeVideoPath = VIDEO_PATH_RE.test(pathname) || (isSameSite && hasImg && pathname.split('/').filter(Boolean).length >= 2);
      if (!looksLikeVideoPath) return;

      const rawTitle = (
        $a.attr('title') ||
        $a.attr('aria-label') ||
        $img.attr('alt') ||
        $img.attr('title') ||
        $a.text()
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (!rawTitle || rawTitle.length < 3 || /^\d{1,3}:\d{2}(?::\d{2})?$/.test(rawTitle)) return;

      cardCount += 1;
      add(resolved.toString(), rawTitle, { thumbnail: thumb, mediaKind: 'webpage', isPageCard: true });
    });
  }

  return { pageTitle: sanitizeAndFixTitle(pageTitle) || pageTitle, items: Array.from(byUrl.values()) };
}

function isIframeBlockedByHeaders(headers: Headers): boolean {
  const xfo = (headers.get('x-frame-options') || '').toLowerCase();
  if (xfo.includes('deny') || xfo.includes('sameorigin')) return true;
  const csp = (headers.get('content-security-policy') || '').toLowerCase();
  if (csp.includes('frame-ancestors')) {
    const match = /frame-ancestors\s+([^;]+)/i.exec(csp);
    if (match?.[1]) {
      const directive = match[1].trim();
      if (directive === '*' || /\s\*(?:\s|$)/.test(directive)) return false;
      return true;
    }
  }
  return false;
}

export async function scrapePageForSearch(
  pageUrl: string
): Promise<Array<{ title: string; url: string; thumbnail?: string; durationSec?: number; mediaKind: MediaKind }>> {
  const { response, finalUrl } = await safeFetch(pageUrl, {
    method: 'GET',
    timeoutMs: 10_000,
    headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return [];
  }
  const html = await readLimitedText(response, 1_500_000);
  const { items } = scrapeHtmlVideos(finalUrl, html);
  return items.map((it) => ({
    title: sanitizeAndFixTitle(it.title) || it.title,
    url: it.url,
    thumbnail: it.thumbnail,
    durationSec: it.durationSec,
    mediaKind: it.mediaKind,
  }));
}

interface YtDlpEntry {
  id?: string;
  title?: string;
  url?: string;
  webpage_url?: string;
  original_url?: string;
  ie_key?: string;
  duration?: number;
  uploader?: string;
  channel?: string;
  thumbnail?: string;
  thumbnails?: Array<{ url?: string }>;
  ext?: string;
  protocol?: string;
  description?: string;
  subtitles?: Record<string, unknown>;
  automatic_captions?: Record<string, unknown>;
}

interface YtDlpInfo extends YtDlpEntry {
  _type?: string;
  entries?: Array<YtDlpEntry | null>;
  extractor?: string;
  manifest_url?: string;
  http_headers?: Record<string, string>;
}

function normalizeYtDlpEntryUrl(entry: YtDlpEntry, parentUrl: string): string | null {
  const candidates = [entry.webpage_url, entry.original_url, entry.url];
  for (const raw of candidates) {
    if (typeof raw === 'string' && /^https?:\/\//i.test(raw.trim())) {
      try {
        return parseHttpUrlSyntax(raw.trim()).toString();
      } catch {
        return null;
      }
    }
  }
  const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : typeof entry.url === 'string' ? entry.url.trim() : '';
  const ie = (entry.ie_key ?? '').toLowerCase();
  if (id && /^[A-Za-z0-9_-]{6,24}$/.test(id) && ie.startsWith('youtube')) {
    return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
  }
  if (id && /^\d{4,16}$/.test(id) && ie === 'vimeo') {
    return `https://vimeo.com/${encodeURIComponent(id)}`;
  }
  if (id && /^[A-Za-z0-9]{4,20}$/.test(id) && ie === 'dailymotion') {
    return `https://www.dailymotion.com/video/${encodeURIComponent(id)}`;
  }
  if (typeof entry.url === 'string' && entry.url.trim()) {
    try {
      return parseHttpUrlSyntax(new URL(entry.url.trim(), parentUrl).toString()).toString();
    } catch {
      return null;
    }
  }
  return null;
}

function pickThumbnail(entry: YtDlpEntry, baseUrl: string): string | undefined {
  if (entry.thumbnail) return safeThumbnailUrl(entry.thumbnail, baseUrl);
  if (Array.isArray(entry.thumbnails) && entry.thumbnails.length > 0) {
    const last = entry.thumbnails[entry.thumbnails.length - 1];
    if (last?.url) return safeThumbnailUrl(last.url, baseUrl);
  }
  return undefined;
}

function inferYtDlpMediaKind(info: YtDlpInfo): MediaKind {
  const ext = (info.ext ?? '').toLowerCase();
  const proto = (info.protocol ?? '').toLowerCase();
  if (ext === 'm3u8' || proto.includes('m3u8')) return 'hls';
  if (ext === 'mpd' || proto.includes('dash')) return 'dash';
  if (ext === 'mp4' || ext === 'm4v') return 'mp4';
  if (info.url) return inferMediaKindFromUrl(info.url) ?? 'video';
  return 'video';
}

function isYtDlpProxyFailure(res: ExecResult): boolean {
  if (res.timedOut) return true;
  const err = res.stderr.toLowerCase();
  return (
    err.includes('connection refused') ||
    err.includes('tunnel connection failed') ||
    err.includes('proxyerror') ||
    err.includes('proxy error') ||
    err.includes('407 proxy authentication') ||
    err.includes('socks') ||
    err.includes('timed out') ||
    err.includes('name or service not known') ||
    err.includes('temporary failure in name resolution') ||
    err.includes('eof occurred in violation of protocol') ||
    err.includes('network is unreachable') ||
    err.includes('remote end closed connection')
  );
}

async function runYtDlpWithProxyFailover(
  baseArgs: string[],
  timeoutMs: number,
  maxStdoutBytes: number,
  options: { forceDirectServer?: boolean; retryDirectOn403?: boolean; targetArg: string }
): Promise<{ res: ExecResult; viaProxy: boolean; proxyFallbackUsed: boolean }> {
  const cmd = engines.ytdlpCmd!;
  const allowServerFallback = !getProxyStrict();
  const poolConfigured = !options.forceDirectServer && hasOutboundProxyConfigured();
  const skipDeadPool = poolConfigured && allowServerFallback && areAllProxiesInCooldown();
  let proxyFallbackUsed = skipDeadPool;

  if (poolConfigured && !skipDeadPool) {
    const maxAttempts = Math.min(2, getProxyPoolCount());
    const tried = new Set<number>();
    const proxyTimeout = Math.min(timeoutMs, 10_000);

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const proxy = allowServerFallback ? getHealthyProxy(tried) : getActiveProxy(tried);
      if (!proxy) break;
      tried.add(proxy.id);

      const res = await runCommand(cmd, [...baseArgs, '--proxy', proxy.rawUrl, '--', options.targetArg], proxyTimeout, maxStdoutBytes);
      if (res.code === 0 && res.stdout.trim()) {
        markProxySuccess(proxy);
        return { res, viaProxy: true, proxyFallbackUsed };
      }
      if (isYtDlpProxyFailure(res)) {
        markProxyFailure(proxy, classifyProxyError(res.timedOut ? 'timeout' : res.stderr));
        continue;
      }
      // Proxy connected fine; optionally retry direct if search/video returned 403 on proxy IP
      if (options.retryDirectOn403 && allowServerFallback && /http error (403|429)/i.test(res.stderr)) {
        const directRes = await runCommand(cmd, [...baseArgs, '--', options.targetArg], timeoutMs, maxStdoutBytes);
        if (directRes.code === 0 && directRes.stdout.trim()) {
          return { res: directRes, viaProxy: false, proxyFallbackUsed: true };
        }
      }
      return { res, viaProxy: true, proxyFallbackUsed };
    }

    if (!allowServerFallback) {
      return {
        res: { code: 1, stdout: '', stderr: 'All configured outbound proxies failed.', timedOut: false },
        viaProxy: true,
        proxyFallbackUsed: false,
      };
    }
    proxyFallbackUsed = true;
  }

  const res = await runCommand(cmd, [...baseArgs, '--', options.targetArg], timeoutMs, maxStdoutBytes);
  return { res, viaProxy: false, proxyFallbackUsed };
}

export async function runYtDlpExtract(safeUrl: string, flatPlaylist: boolean): Promise<YtDlpInfo | null> {
  if (!engines.ytdlpCmd) return null;
  const args = [
    ...engines.ytdlpPrefixArgs,
    '--dump-single-json',
    '--skip-download',
    '--no-warnings',
    '--quiet',
    '--no-config',
    '--no-exec',
    '--no-batch-file',
    '--no-cookies-from-browser',
    '--retries',
    '1',
    '--extractor-retries',
    '1',
    '--socket-timeout',
    '10',
    '--proto',
    'http,https,m3u8_native',
    '--proto-manifests',
    'http,https',
    '--user-agent',
    DEFAULT_USER_AGENT,
  ];
  if (flatPlaylist) {
    args.push('--flat-playlist', '--playlist-end', String(MAX_PLAYLIST_ITEMS));
  } else {
    args.push('--no-playlist', '-f', 'best[ext=mp4]/best[vcodec!=none][acodec!=none]/best');
  }

  const { res } = await runYtDlpWithProxyFailover(args, 18_000, 14 * 1024 * 1024, {
    targetArg: safeUrl,
    retryDirectOn403: true,
  });
  if (res.code !== 0 || !res.stdout.trim()) {
    return null;
  }
  try {
    return JSON.parse(res.stdout.trim()) as YtDlpInfo;
  } catch {
    return null;
  }
}

export interface YtSearchRawItem {
  title: string;
  url: string;
  thumbnail?: string;
  durationSec?: number;
  uploader?: string;
  translated: boolean;
}

export interface YtDlpSearchResult {
  items: YtSearchRawItem[];
  viaProxy: boolean;
  proxyFallbackUsed: boolean;
}

export async function runYtDlpSearch(
  targetQuery: string,
  options: { forceDirectServer?: boolean } = {}
): Promise<YtDlpSearchResult> {
  if (!engines.ytdlpCmd || !targetQuery.trim()) {
    return { items: [], viaProxy: false, proxyFallbackUsed: false };
  }
  const args = [
    ...engines.ytdlpPrefixArgs,
    '--dump-single-json',
    '--flat-playlist',
    '--skip-download',
    '--no-warnings',
    '--quiet',
    '--no-config',
    '--no-exec',
    '--no-batch-file',
    '--no-cookies-from-browser',
    '--retries',
    '1',
    '--extractor-retries',
    '1',
    '--socket-timeout',
    '8',
    '--user-agent',
    DEFAULT_USER_AGENT,
  ];
  const { res, viaProxy, proxyFallbackUsed } = await runYtDlpWithProxyFailover(
    args,
    10_000,
    8 * 1024 * 1024,
    { targetArg: targetQuery, forceDirectServer: options.forceDirectServer, retryDirectOn403: true }
  );
  if (res.code !== 0 || !res.stdout.trim()) {
    return { items: [], viaProxy, proxyFallbackUsed };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim()) as YtDlpInfo;
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries.filter((e): e is YtDlpEntry => Boolean(e))
      : [];
    const out: YtSearchRawItem[] = [];
    for (const entry of entries) {
      const normalized = normalizeYtDlpEntryUrl(entry, 'https://www.youtube.com');
      if (!normalized) continue;
      const rawTitle = (entry.title ?? '').trim() || 'مقطع بدون عنوان';
      const title = sanitizeAndFixTitle(rawTitle) || rawTitle;
      out.push({
        title,
        url: normalized,
        thumbnail: pickThumbnail(entry, normalized),
        durationSec:
          typeof entry.duration === 'number' && entry.duration > 0
            ? Math.round(entry.duration)
            : undefined,
        uploader: entry.uploader || entry.channel,
        translated: isTranslatedEntry(title, entry),
      });
    }
    return { items: out, viaProxy, proxyFallbackUsed };
  } catch {
    return { items: [], viaProxy, proxyFallbackUsed };
  }
}

export async function extractUrl(rawUrl: string): Promise<ExtractResponse> {
  const parsed = await assertSafePublicUrl(rawUrl);
  const safeUrl = parsed.toString();
  const host = parsed.hostname.replace(/^www\./, '');

  // Step 1: Fast-path for obvious direct media files (.mp4, .m3u8, .webm, .mpd, etc.)
  const urlKind = inferMediaKindFromUrl(safeUrl);
  if (urlKind) {
    let confirmedKind: MediaKind = urlKind;
    let finalUrl = safeUrl;
    try {
      const head = await safeFetch(safeUrl, { method: 'HEAD', timeoutMs: 6000 });
      finalUrl = head.finalUrl;
      await head.response.body?.cancel().catch(() => undefined);
      const headerKind = inferMediaKindFromContentType(head.response.headers.get('content-type'));
      if (headerKind) confirmedKind = headerKind;
    } catch {
      // Proceed even if server blocks HEAD requests; player/downloader will handle it
    }

    const directTitle = sanitizeAndFixTitle(titleFromUrl(finalUrl, 'ملف فيديو مباشر')) || 'ملف فيديو مباشر';
    const item = mediaCache.saveVideo({
      title: directTitle,
      url: finalUrl,
      streamUrl: finalUrl,
      streamResolvedAt: Date.now(),
      host: new URL(finalUrl).hostname.replace(/^www\./, ''),
      isVideo: true,
      translated: isTranslatedText(directTitle),
      mediaKind: confirmedKind,
      method: 'direct-media',
    });

    return {
      kind: 'single',
      method: 'direct-media',
      sourceUrl: safeUrl,
      host: item.host,
      item: toPublicVideoItem(item, true),
    };
  }

  // Step 2: Hybrid extraction — try yt-dlp first (supports 1000+ platforms & playlists)
  const ytdlpInfo = await runYtDlpExtract(safeUrl, true);
  if (ytdlpInfo) {
    const rawEntries = Array.isArray(ytdlpInfo.entries) ? ytdlpInfo.entries.filter((e): e is YtDlpEntry => Boolean(e)) : [];
    const isPlaylistLike = (ytdlpInfo._type === 'playlist' || ytdlpInfo._type === 'multi_video') && rawEntries.length > 0;

    if (isPlaylistLike && rawEntries.length > 1) {
      const plTitle = sanitizeAndFixTitle((ytdlpInfo.title ?? '').trim()) || `قائمة فيديوهات — ${host}`;
      const siteItem = mediaCache.saveVideo({
        title: plTitle,
        url: safeUrl,
        streamUrl: safeUrl,
        referer: safeUrl,
        host,
        isVideo: false,
        translated: isTranslatedText(plTitle),
        mediaKind: 'webpage',
        method: 'ytdlp',
      });
      const playlist = mediaCache.savePlaylist({
        title: plTitle,
        sourceUrl: safeUrl,
        host,
        method: 'ytdlp',
        itemIds: [],
        totalCount: 0,
        siteItemId: siteItem.id,
      });

      const savedItems: VideoItem[] = [];
      for (let i = 0; i < Math.min(rawEntries.length, MAX_PLAYLIST_ITEMS); i += 1) {
        const entry = rawEntries[i];
        const entryUrl = normalizeYtDlpEntryUrl(entry, safeUrl);
        if (!entryUrl) continue;
        const entryHost = new URL(entryUrl).hostname.replace(/^www\./, '');
        const cleanTitle = sanitizeAndFixTitle((entry.title ?? '').trim()) || `فيديو ${savedItems.length + 1}`;
        const saved = mediaCache.saveVideo({
          title: cleanTitle,
          url: entryUrl,
          referer: safeUrl,
          thumbnail: pickThumbnail(entry, entryUrl),
          durationSec: typeof entry.duration === 'number' && entry.duration > 0 ? Math.round(entry.duration) : undefined,
          uploader: entry.uploader || entry.channel,
          host: entryHost,
          isVideo: true,
          translated: isTranslatedEntry(cleanTitle, entry),
          mediaKind: inferMediaKindFromUrl(entryUrl) ?? 'video',
          method: 'ytdlp',
          playlistId: playlist.id,
          playlistIndex: savedItems.length,
        });
        savedItems.push(saved);
        playlist.itemIds.push(saved.id);
      }
      playlist.totalCount = savedItems.length;

      if (savedItems.length === 1) {
        return {
          kind: 'single',
          method: 'ytdlp',
          sourceUrl: safeUrl,
          host,
          item: toPublicVideoItem(savedItems[0], false),
        };
      }
      if (savedItems.length > 1) {
        const publicSite = toPublicVideoItem(siteItem, true);
        return {
          kind: 'playlist',
          method: 'ytdlp',
          sourceUrl: safeUrl,
          host,
          siteItem: publicSite,
          playlist: {
            id: playlist.id,
            title: playlist.title,
            totalCount: playlist.totalCount,
            watchPath: `/watch?list=${encodeURIComponent(playlist.id)}`,
            siteItem: publicSite,
            items: savedItems.map((it) => toPublicVideoItem(it, false)),
          },
        };
      }
    }

    // Single video resolved by yt-dlp
    const singleSource = rawEntries.length === 1 ? rawEntries[0] : ytdlpInfo;
    const singleUrl = normalizeYtDlpEntryUrl(singleSource, safeUrl) ?? safeUrl;
    const directStreamCandidate =
      typeof ytdlpInfo.url === 'string' && /^https?:\/\//i.test(ytdlpInfo.url) && ytdlpInfo.url !== singleUrl
        ? ytdlpInfo.url
        : typeof ytdlpInfo.manifest_url === 'string' && /^https?:\/\//i.test(ytdlpInfo.manifest_url)
          ? ytdlpInfo.manifest_url
          : undefined;

    let validatedStream: string | undefined;
    if (directStreamCandidate) {
      try {
        validatedStream = parseHttpUrlSyntax(directStreamCandidate).toString();
      } catch {
        validatedStream = undefined;
      }
    }

    const rawSingleTitle = (singleSource.title ?? ytdlpInfo.title ?? '').trim() || titleFromUrl(singleUrl, 'فيديو');
    const cleanSingleTitle = sanitizeAndFixTitle(rawSingleTitle) || rawSingleTitle;
    const item = mediaCache.saveVideo({
      title: cleanSingleTitle,
      url: singleUrl,
      streamUrl: validatedStream,
      streamResolvedAt: validatedStream ? Date.now() : undefined,
      referer: ytdlpInfo.http_headers?.Referer ?? safeUrl,
      thumbnail: pickThumbnail(singleSource, singleUrl) ?? pickThumbnail(ytdlpInfo, safeUrl),
      durationSec:
        typeof (singleSource.duration ?? ytdlpInfo.duration) === 'number' &&
        Number(singleSource.duration ?? ytdlpInfo.duration) > 0
          ? Math.round(Number(singleSource.duration ?? ytdlpInfo.duration))
          : undefined,
      uploader: singleSource.uploader || singleSource.channel || ytdlpInfo.uploader || ytdlpInfo.channel,
      host: new URL(singleUrl).hostname.replace(/^www\./, ''),
      isVideo: true,
      translated: isTranslatedEntry(cleanSingleTitle, ytdlpInfo),
      mediaKind: inferYtDlpMediaKind(ytdlpInfo),
      method: 'ytdlp',
    });

    return {
      kind: 'single',
      method: 'ytdlp',
      sourceUrl: safeUrl,
      host: item.host,
      item: toPublicVideoItem(item, Boolean(validatedStream)),
    };
  }

  // Step 3: Fallback HTML scraping (for any regular website not supported by yt-dlp)
  let scrapeWarning: string | undefined;
  let pageTitle = host;
  let scraped: ScrapedCandidate[] = [];
  let finalPageUrl = safeUrl;
  let embedBlocked = false;

  try {
    const { response, finalUrl, proxyFallbackUsed } = await safeFetch(safeUrl, {
      method: 'GET',
      timeoutMs: 12_000,
      headers: {
        Accept: 'text/html,application/xhtml+xml,video/*,application/vnd.apple.mpegurl,*/*;q=0.8',
      },
    });
    finalPageUrl = finalUrl;
    embedBlocked = isIframeBlockedByHeaders(response.headers);
    if (proxyFallbackUsed) {
      scrapeWarning = 'تعذر الوصول عبر البروكسي الصادر، فتم فتح الصفحة عبر اتصال الخادم المباشر.';
    }

    const ctKind = inferMediaKindFromContentType(response.headers.get('content-type'));
    if (ctKind) {
      await response.body?.cancel().catch(() => undefined);
      const item = mediaCache.saveVideo({
        title: titleFromUrl(finalUrl, 'ملف فيديو مباشر'),
        url: finalUrl,
        streamUrl: finalUrl,
        streamResolvedAt: Date.now(),
        host: new URL(finalUrl).hostname.replace(/^www\./, ''),
        isVideo: true,
        mediaKind: ctKind,
        method: 'direct-media',
      });
      return {
        kind: 'single',
        method: 'direct-media',
        sourceUrl: safeUrl,
        host: item.host,
        item: toPublicVideoItem(item, true),
      };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      scrapeWarning = `أعاد الموقع رمز الاستجابة ${response.status} عند الفحص التلقائي. يمكنك فتح الصفحة مباشرة كمتصفح.`;
    } else {
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (!contentType || contentType.includes('text/') || contentType.includes('html') || contentType.includes('xml') || contentType.includes('json')) {
        const html = await readLimitedText(response, 2_000_000);
        const result = scrapeHtmlVideos(finalUrl, html);
        pageTitle = result.pageTitle;
        scraped = result.items;
      } else {
        await response.body?.cancel().catch(() => undefined);
        scrapeWarning = 'هذا الرابط لا يحتوي على صفحة HTML أو ملف فيديو قابل للاستخراج التلقائي.';
      }
    }
  } catch (err) {
    // Only block invalid URL syntax or private/local network redirects (400).
    // For network/502/413 scrape errors on a valid public URL, always fall through to webpage fallback.
    if (err instanceof UrlValidationError && err.statusCode === 400) {
      throw err;
    }
    scrapeWarning =
      err instanceof UrlValidationError && err.message.includes('البروكسي')
        ? `${err.message} يمكنك فتح الموقع مباشرة من المتصفح أدناه.`
        : 'تعذر قراءة محتوى الصفحة تلقائياً (قد يتطلب الموقع تشغيل JavaScript أو يمنع الفحص). يمكنك فتحه مباشرة كمتصفح.';
  }

  const finalHost = new URL(finalPageUrl).hostname.replace(/^www\./, '');

  if (scraped.length === 1 && !scraped[0].isPageCard) {
    const only = scraped[0];
    const isDirectStream = only.mediaKind === 'mp4' || only.mediaKind === 'hls' || only.mediaKind === 'dash' || only.mediaKind === 'video';
    const cleanOnlyTitle = sanitizeAndFixTitle(only.title) || only.title;
    const siteItem = mediaCache.saveVideo({
      title: pageTitle || finalPageUrl,
      url: finalPageUrl,
      streamUrl: finalPageUrl,
      referer: finalPageUrl,
      host: finalHost,
      isVideo: false,
      translated: isTranslatedText(pageTitle),
      mediaKind: 'webpage',
      embedBlocked,
      method: 'html-scrape',
    });
    const item = mediaCache.saveVideo({
      title: cleanOnlyTitle,
      url: only.url,
      streamUrl: isDirectStream ? only.url : undefined,
      streamResolvedAt: isDirectStream ? Date.now() : undefined,
      embedUrl: only.isEmbed ? only.url : undefined,
      referer: finalPageUrl,
      thumbnail: only.thumbnail,
      durationSec: only.durationSec,
      host: new URL(only.url).hostname.replace(/^www\./, ''),
      isVideo: true,
      translated: isTranslatedText(cleanOnlyTitle),
      mediaKind: only.mediaKind,
      method: 'html-scrape',
    });
    return {
      kind: 'single',
      method: 'html-scrape',
      sourceUrl: safeUrl,
      host: finalHost,
      warning: scrapeWarning,
      siteItem: toPublicVideoItem(siteItem, true),
      item: toPublicVideoItem(item, isDirectStream),
    };
  }

  if (scraped.length >= 1) {
    const cleanPageTitle = sanitizeAndFixTitle(pageTitle) || `فيديوهات من ${finalHost}`;
    const siteItem = mediaCache.saveVideo({
      title: cleanPageTitle,
      url: finalPageUrl,
      streamUrl: finalPageUrl,
      referer: finalPageUrl,
      host: finalHost,
      isVideo: false,
      translated: isTranslatedText(cleanPageTitle),
      mediaKind: 'webpage',
      embedBlocked,
      method: 'html-scrape',
    });
    const playlist = mediaCache.savePlaylist({
      title: cleanPageTitle,
      sourceUrl: finalPageUrl,
      host: finalHost,
      method: 'html-scrape',
      itemIds: [],
      totalCount: 0,
      siteItemId: siteItem.id,
      warning: scrapeWarning,
    });

    const savedItems: VideoItem[] = scraped.slice(0, MAX_PLAYLIST_ITEMS).map((cand, idx) => {
      const isDirectStream =
        !cand.isPageCard &&
        (cand.mediaKind === 'mp4' || cand.mediaKind === 'hls' || cand.mediaKind === 'dash' || cand.mediaKind === 'video');
      const cleanCandTitle = sanitizeAndFixTitle(cand.title) || cand.title;
      const saved = mediaCache.saveVideo({
        title: cleanCandTitle,
        url: cand.url,
        streamUrl: isDirectStream ? cand.url : undefined,
        streamResolvedAt: isDirectStream ? Date.now() : undefined,
        embedUrl: cand.isEmbed ? cand.url : undefined,
        referer: finalPageUrl,
        thumbnail: cand.thumbnail,
        durationSec: cand.durationSec,
        host: new URL(cand.url).hostname.replace(/^www\./, ''),
        isVideo: !cand.isPageCard,
        translated: isTranslatedText(cleanCandTitle),
        mediaKind: cand.isPageCard ? 'webpage' : cand.mediaKind,
        method: 'html-scrape',
        playlistId: playlist.id,
        playlistIndex: idx,
      });
      playlist.itemIds.push(saved.id);
      return saved;
    });
    playlist.totalCount = savedItems.length;

    const publicSite = toPublicVideoItem(siteItem, true);
    return {
      kind: 'playlist',
      method: 'html-scrape',
      sourceUrl: safeUrl,
      host: finalHost,
      warning: scrapeWarning,
      siteItem: publicSite,
      playlist: {
        id: playlist.id,
        title: playlist.title,
        totalCount: playlist.totalCount,
        watchPath: `/watch?list=${encodeURIComponent(playlist.id)}`,
        siteItem: publicSite,
        warning: scrapeWarning,
        items: savedItems.map((it) => toPublicVideoItem(it, false)),
      },
    };
  }

  // Step 4: Webpage fallback — never reject a valid public HTTP(S) URL
  const method: ExtractionMethod = 'webpage-fallback';
  const fallbackItem = mediaCache.saveVideo({
    title: pageTitle || finalPageUrl,
    url: finalPageUrl,
    streamUrl: finalPageUrl,
    referer: finalPageUrl,
    host: finalHost,
    isVideo: false,
    mediaKind: 'webpage',
    embedBlocked,
    method,
  });

  return {
    kind: 'webpage',
    method,
    sourceUrl: safeUrl,
    host: finalHost,
    warning: scrapeWarning,
    item: toPublicVideoItem(fallbackItem, true),
  };
}

function deriveKnownEmbedUrl(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      const v =
        u.searchParams.get('v') ||
        /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/.exec(u.pathname)?.[1];
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) {
        return `https://www.youtube-nocookie.com/embed/${v}?rel=0`;
      }
    }
    if (host === 'youtu.be') {
      const v = u.pathname.replace(/^\/+/, '').split('/')[0];
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) {
        return `https://www.youtube-nocookie.com/embed/${v}?rel=0`;
      }
    }
    if (host === 'vimeo.com') {
      const id = /^\/(?:video\/|channels\/[^/]+\/|groups\/[^/]+\/videos\/)?(\d{5,16})/.exec(u.pathname)?.[1];
      if (id) return `https://player.vimeo.com/video/${id}`;
    }
    if (host === 'dailymotion.com' || host === 'dai.ly') {
      const id =
        host === 'dai.ly'
          ? u.pathname.replace(/^\/+/, '').split('/')[0]
          : /^\/(?:video|embed\/video)\/([A-Za-z0-9]{5,20})/.exec(u.pathname)?.[1];
      if (id) return `https://www.dailymotion.com/embed/video/${encodeURIComponent(id)}`;
    }
    if (host === 'ok.ru') {
      const id = /^\/(?:video|videoembed|live)\/(\d{5,20})/.exec(u.pathname)?.[1];
      if (id) return `https://ok.ru/videoembed/${id}`;
    }
    if (host === 'streamable.com') {
      const id = /^\/(?:e\/)?([A-Za-z0-9]{4,16})/.exec(u.pathname)?.[1];
      if (id) return `https://streamable.com/e/${id}`;
    }
    if (host === 'archive.org') {
      const id = /^\/(?:details|embed)\/([^/?#]+)/.exec(u.pathname)?.[1];
      if (id) return `https://archive.org/embed/${encodeURIComponent(id)}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function resolveStreamForItem(item: VideoItem): Promise<VideoItem> {
  if (!item.isVideo) return item;

  const urlKind = inferMediaKindFromUrl(item.url);
  if (urlKind && !item.streamUrl) {
    return (
      mediaCache.updateVideo(item.id, {
        streamUrl: item.url,
        mediaKind: urlKind,
        streamResolvedAt: Date.now(),
      }) ?? item
    );
  }

  const knownEmbed = item.embedUrl || deriveKnownEmbedUrl(item.url);

  if (item.streamUrl && item.streamResolvedAt && Date.now() - item.streamResolvedAt < STREAM_CACHE_TTL_MS) {
    return item;
  }

  // Resolve fresh direct stream URL via yt-dlp
  try {
    await assertSafePublicUrl(item.url);
    const info = await runYtDlpExtract(item.url, false);
    if (info) {
      const candidate =
        (typeof info.url === 'string' && /^https?:\/\//i.test(info.url) && info.url) ||
        (typeof info.manifest_url === 'string' && /^https?:\/\//i.test(info.manifest_url) && info.manifest_url) ||
        undefined;

      if (candidate) {
        const verified = (await assertSafePublicUrl(candidate)).toString();
        return (
          mediaCache.updateVideo(item.id, {
            streamUrl: verified,
            embedUrl: knownEmbed,
            streamResolvedAt: Date.now(),
            title:
              item.title.startsWith('فيديو ') && info.title
                ? info.title.trim()
                : item.title,
            durationSec: item.durationSec ?? (typeof info.duration === 'number' ? Math.round(info.duration) : undefined),
            thumbnail: item.thumbnail ?? pickThumbnail(info, item.url),
            referer: info.http_headers?.Referer ?? item.referer,
            mediaKind: inferYtDlpMediaKind(info),
          }) ?? item
        );
      }
    }
  } catch {
    // Fall back to embed or existing URL below
  }

  if (knownEmbed) {
    return (
      mediaCache.updateVideo(item.id, {
        streamUrl: knownEmbed,
        embedUrl: knownEmbed,
        mediaKind: 'embed',
        streamResolvedAt: Date.now(),
      }) ?? item
    );
  }

  return (
    mediaCache.updateVideo(item.id, {
      streamUrl: item.streamUrl ?? item.url,
      streamResolvedAt: Date.now(),
    }) ?? item
  );
}

export interface DownloadResult {
  filePath: string;
  fileSizeBytes: number;
  filename: string;
  mimeType: string;
  cleanup: () => Promise<void>;
}

function mimeFromExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mkv') return 'video/x-matroska';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.ogv') return 'video/ogg';
  return 'application/octet-stream';
}

export async function downloadItemFile(
  item: VideoItem,
  quality: Quality,
  options: { forTelegram?: boolean } = {}
): Promise<DownloadResult> {
  if (quality !== 'medium' && quality !== 'high') {
    throw new UrlValidationError('الجودة غير صالحة. الخيارات المسموحة فقط: متوسطة أو عالية.');
  }
  if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) {
    throw new UrlValidationError('الخادم مشغول حالياً بعدد كافٍ من التحميلات. يرجى المحاولة بعد قليل.', 503);
  }

  const safeUrl = (await assertSafePublicUrl(item.url)).toString();
  const jobDir = resolveConfinedPath(DOWNLOAD_ROOT, crypto.randomUUID());
  await fs.mkdir(jobDir, { recursive: true, mode: 0o700 });

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await fs.rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
  };

  activeDownloads += 1;
  try {
    const forTelegram = Boolean(options.forTelegram);
    const maxBytes = forTelegram ? TELEGRAM_MAX_DOWNLOAD_BYTES : WEB_MAX_DOWNLOAD_BYTES;
    const directKind = inferMediaKindFromUrl(safeUrl);

    // Direct non-segmented file download (MP4/WebM/etc.)
    if (directKind && directKind !== 'hls' && directKind !== 'dash') {
      const headers: Record<string, string> = {};
      if (item.referer) headers.Referer = item.referer;
      const { response } = await safeFetch(safeUrl, { method: 'GET', headers, timeoutMs: 45_000 });
      if (!response.ok || !response.body) {
        throw new Error(`فشل جلب الملف من المصدر (رمز ${response.status}).`);
      }

      const rawLength = Number(response.headers.get('content-length') ?? '0');
      const allowTranscodeCap = quality === 'medium' && engines.ffmpegAvailable ? maxBytes * 2 : maxBytes;
      if (Number.isFinite(rawLength) && rawLength > allowTranscodeCap) {
        await response.body.cancel().catch(() => undefined);
        const mb = (rawLength / (1024 * 1024)).toFixed(1);
        throw new Error(`حجم الملف (${mb} MB) يتجاوز الحد المسموح للتحميل المباشر.`);
      }

      const srcExt = path.extname(new URL(safeUrl).pathname).replace('.', '') || 'mp4';
      const srcPath = resolveConfinedPath(jobDir, `source.${srcExt.replace(/[^a-zA-Z0-9]/g, '') || 'mp4'}`);

      let written = 0;
      const nodeStream = Readable.fromWeb(response.body as never);
      const limiter = new Readable({ read() {} });
      nodeStream.on('data', (chunk: Buffer) => {
        written += chunk.length;
        if (written > allowTranscodeCap) {
          nodeStream.destroy(new Error('تجاوز الملف الحد الأقصى للحجم المسموح أثناء التنزيل.'));
          return;
        }
        limiter.push(chunk);
      });
      nodeStream.on('end', () => limiter.push(null));
      nodeStream.on('error', (err) => limiter.destroy(err));

      await pipeline(limiter, createWriteStream(srcPath));

      let finalPath = srcPath;
      if (quality === 'medium' && engines.ffmpegAvailable) {
        const outPath = resolveConfinedPath(jobDir, 'medium.mp4');
        const ffRes = await runCommand(
          'ffmpeg',
          [
            '-y',
            '-i',
            srcPath,
            '-vf',
            "scale=-2:'min(480,ih)'",
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '27',
            '-c:a',
            'aac',
            '-b:a',
            '96k',
            '-movflags',
            '+faststart',
            outPath,
          ],
          90_000,
          16_384
        );
        if (ffRes.code === 0 && existsSync(outPath)) {
          finalPath = outPath;
        }
      }

      const stat = await fs.stat(finalPath);
      const ext = path.extname(finalPath).replace('.', '') || 'mp4';
      return {
        filePath: finalPath,
        fileSizeBytes: stat.size,
        filename: sanitizeFilename(`${item.title}_${quality === 'medium' ? '480p' : '1080p'}`, ext),
        mimeType: mimeFromExt(finalPath),
        cleanup,
      };
    }

    // Platform / HLS / webpage download via yt-dlp
    if (!engines.ytdlpCmd) {
      throw new Error('محرك yt-dlp غير متوفر على الخادم لتحميل هذا النوع من الروابط.');
    }

    const formatStr =
      quality === 'medium'
        ? forTelegram
          ? 'bestvideo[height<=480][ext=mp4][filesize<42M]+bestaudio[ext=m4a][filesize<8M]/best[height<=480][ext=mp4][filesize<49M]/bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/best[height<=480]/best'
          : 'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/best[height<=480]/best'
        : forTelegram
          ? 'bestvideo[height<=1080][ext=mp4][filesize<42M]+bestaudio[ext=m4a][filesize<8M]/best[height<=1080][ext=mp4][filesize<49M]/best[height<=720][ext=mp4][filesize<49M]/bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best'
          : 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best[height<=1080]/best';

    const outTemplate = resolveConfinedPath(jobDir, 'media.%(ext)s');
    const args = [
      ...engines.ytdlpPrefixArgs,
      '--no-playlist',
      '--no-warnings',
      '--quiet',
      '--no-config',
      '--no-exec',
      '--no-batch-file',
      '--no-cookies-from-browser',
      '--max-downloads',
      '1',
      '--max-filesize',
      forTelegram ? '60M' : '250M',
      '--socket-timeout',
      '15',
      '--proto',
      'http,https,m3u8_native',
      '--proto-manifests',
      'http,https',
      '--user-agent',
      DEFAULT_USER_AGENT,
      '-f',
      formatStr,
      '-o',
      outTemplate,
    ];
    if (engines.ffmpegAvailable) {
      args.push('--merge-output-format', 'mp4');
    }
    if (item.referer) {
      try {
        parseHttpUrlSyntax(item.referer);
        args.push('--referer', item.referer);
      } catch {
        // Ignore unsafe referer
      }
    }
    const { res } = await runYtDlpWithProxyFailover(args, 120_000, 64_000, {
      targetArg: safeUrl,
      retryDirectOn403: true,
    });
    const files = await fs.readdir(jobDir);
    const downloadedName =
      files.find((f) => f === 'media.mp4') ??
      files.find((f) => f.startsWith('media.') && !f.endsWith('.part') && !f.endsWith('.ytdl'));

    if (!downloadedName) {
      if (res.timedOut) {
        throw new Error('انتهت مهلة التحميل قبل اكتمال الملف.');
      }
      const errSnippet = res.stderr.trim().split('\n').pop()?.slice(0, 140) || '';
      if (/max-filesize|larger than max/i.test(errSnippet)) {
        throw new Error('حجم الفيديو يتجاوز الحد الأقصى المسموح. جرّب الجودة المتوسطة.');
      }
      throw new Error('تعذر تحميل هذا الرابط مباشرة. قد يكون محمياً أو غير مدعوم للتنزيل.');
    }

    const filePath = resolveConfinedPath(jobDir, downloadedName);
    const stat = await fs.stat(filePath);
    const ext = path.extname(filePath).replace('.', '') || 'mp4';

    return {
      filePath,
      fileSizeBytes: stat.size,
      filename: sanitizeFilename(`${item.title}_${quality === 'medium' ? '480p' : '1080p'}`, ext),
      mimeType: mimeFromExt(filePath),
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  } finally {
    activeDownloads = Math.max(0, activeDownloads - 1);
  }
}

export function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}
