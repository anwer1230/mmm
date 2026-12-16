import * as cheerio from 'cheerio';
import { mediaCache, toPublicVideoItem } from './cache.ts';
import { getProxyStrict } from './config.ts';
import {
  inferMediaKindFromUrl,
  runYtDlpSearch,
  scrapePageForSearch,
} from './extractor.ts';
import {
  getProxyConfigWarning,
  hasOutboundProxyConfigured,
} from './proxy.ts';
import {
  cleanDomain,
  extractMeaningfulTokens,
  hasArabicText,
  isTranslatedText,
  parseDurationText,
  sanitizeAndFixTitle,
  stripLatinDiacritics,
} from './queryUtils.ts';
import {
  assertSafePublicUrl,
  parseHttpUrlSyntax,
  readLimitedText,
  safeFetch,
} from './security.ts';
import type { ExtractResponse, MediaKind, VideoItem } from './types.ts';

interface SearchCandidate {
  title: string;
  url: string;
  publisher: string;
  host: string;
  thumbnail?: string;
  durationSec?: number;
  translated: boolean;
  isVideo: boolean;
  mediaKind: MediaKind;
  snippet?: string;
}

interface ProviderRunContext {
  forceDirectServer: boolean;
  anyViaProxy: boolean;
  proxyFallbackUsed: boolean;
}

const DIRECT_VIDEO_HOSTS = [
  /(^|\.)youtu\.be$/i,
  /(^|\.)vimeo\.com$/i,
  /(^|\.)dailymotion\.com$/i,
  /(^|\.)dai\.ly$/i,
  /(^|\.)tiktok\.com$/i,
  /(^|\.)rumble\.com$/i,
  /(^|\.)streamable\.com$/i,
  /(^|\.)odysee\.com$/i,
  /(^|\.)bitchute\.com$/i,
  /(^|\.)ok\.ru$/i,
  /(^|\.)vk\.com$/i,
  /(^|\.)rutube\.ru$/i,
  /(^|\.)bilibili\.com$/i,
  /(^|\.)twitch\.tv$/i,
  /(^|\.)fb\.watch$/i,
  /(^|\.)archive\.org$/i,
];

const GENERIC_JUNK_HOSTS = new Set([
  'accounts.google.com',
  'music.youtube.com',
  'studio.youtube.com',
  'support.google.com',
  'play.google.com',
  'apps.apple.com',
  'bing.com',
  'www.bing.com',
  'go.microsoft.com',
]);

function looksLikeVideoPlatformUrl(rawUrl: string): boolean {
  if (inferMediaKindFromUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (/(^|\.)youtube\.com$/i.test(host)) {
      return /^\/(watch|shorts|live|embed)\b/i.test(pathname);
    }
    if (/(^|\.)facebook\.com$/i.test(host)) {
      return /^\/(watch|reel|share\/v|[^/]+\/videos)\b/i.test(pathname) || pathname.includes('/videos/');
    }
    if (/(^|\.)instagram\.com$/i.test(host)) {
      return /^\/(reel|reels|p|tv)\b/i.test(pathname);
    }
    if (/(^|\.)(x|twitter)\.com$/i.test(host)) {
      return /\/status\/\d+/.test(pathname);
    }
    if (/(^|\.)archive\.org$/i.test(host)) {
      return pathname.startsWith('/details/') || pathname.startsWith('/embed/');
    }
    if (/(^|\.)vk\.com$/i.test(host)) {
      return pathname.startsWith('/video');
    }
    if (/(^|\.)ok\.ru$/i.test(host)) {
      return pathname.startsWith('/video') || pathname.startsWith('/live');
    }
    return DIRECT_VIDEO_HOSTS.some((re) => re.test(host));
  } catch {
    return false;
  }
}

function isGenericJunkUrl(rawUrl: string, queryLower: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (GENERIC_JUNK_HOSTS.has(host) || GENERIC_JUNK_HOSTS.has(u.hostname.toLowerCase())) {
      return true;
    }
    // Drop generic YouTube/Google homepages unless user explicitly searched for them
    if ((host === 'youtube.com' || host === 'm.youtube.com') && !queryLower.includes('youtube')) {
      const p = u.pathname.replace(/\/+$/, '');
      if (p === '' || p === '/youtube' || p === '/feed' || p.startsWith('/feed/') || p === '/channel/UC-9-kyTW8ZkZNDHQJ6FgpwQ') {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function safeThumb(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let val = raw.trim();
  if (val.startsWith('//')) val = `https:${val}`;
  if (val.startsWith('data:')) return undefined;
  try {
    const u = new URL(val);
    if (u.protocol === 'https:' || u.protocol === 'http:') {
      parseHttpUrlSyntax(u.toString());
      return u.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function cleanDisplayTitle(raw: string, fallback: string): string {
  const fixed = sanitizeAndFixTitle(raw || '') || (raw || '').replace(/\s+/g, ' ').trim();
  if (!fixed) return fallback;
  return fixed.length > 140 ? `${fixed.slice(0, 139).trimEnd()}…` : fixed;
}

function decodeBingRedirect(rawHref: string): string {
  try {
    const u = new URL(rawHref);
    if (u.hostname.toLowerCase().endsWith('bing.com') && u.pathname.startsWith('/ck/a')) {
      const encoded = u.searchParams.get('u') || '';
      if (encoded.startsWith('a1') && encoded.length > 2) {
        const decoded = Buffer.from(encoded.slice(2), 'base64url').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
  } catch {
    // Keep original href
  }
  return rawHref;
}

function scoreRelevance(item: SearchCandidate, tokens: string[], normalizedQuery: string): number {
  if (tokens.length === 0) return 1;
  const haystack = stripLatinDiacritics(`${item.title} ${item.snippet || ''} ${item.url}`.toLowerCase());
  let score = 0;
  for (const tok of tokens) {
    if (haystack.includes(tok)) {
      score += tok.length >= 4 ? 2 : 1;
    }
  }
  if (normalizedQuery.length >= 4 && haystack.includes(normalizedQuery)) {
    score += 4;
  }
  return score;
}

async function trackedFetch(
  url: string,
  opts: { timeoutMs: number; headers?: Record<string, string> },
  ctx: ProviderRunContext
) {
  const res = await safeFetch(url, {
    method: 'GET',
    timeoutMs: opts.timeoutMs,
    headers: opts.headers,
    forceDirectServer: ctx.forceDirectServer,
  });
  if (res.viaProxy) ctx.anyViaProxy = true;
  if (res.proxyFallbackUsed) ctx.proxyFallbackUsed = true;
  return res;
}

const vqdCache = new Map<string, { vqd: string; expiresAt: number }>();

async function fetchDdgVqd(query: string, ctx: ProviderRunContext): Promise<string | null> {
  const key = `${ctx.forceDirectServer ? 'd:' : 'p:'}${query.toLowerCase().trim()}`;
  const cached = vqdCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.vqd;

  try {
    const url = `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
    const { response } = await trackedFetch(
      url,
      { timeoutMs: 7_000, headers: { Accept: 'text/html,*/*;q=0.8' } },
      ctx
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const html = await readLimitedText(response, 350_000);
    const match = /vqd=["']?([0-9-]+)["']?/.exec(html);
    if (!match?.[1]) return null;
    vqdCache.set(key, { vqd: match[1], expiresAt: Date.now() + 10 * 60 * 1000 });
    if (vqdCache.size > 200) {
      const oldest = vqdCache.keys().next().value;
      if (oldest) vqdCache.delete(oldest);
    }
    return match[1];
  } catch {
    return null;
  }
}

interface DdgVideoRow {
  content?: string;
  embed_url?: string;
  title?: string;
  description?: string;
  publisher?: string;
  duration?: string;
  images?: { large?: string; medium?: string; small?: string; motion?: string };
}

async function searchDuckDuckGoVideos(
  query: string,
  maxResults: number,
  ctx: ProviderRunContext
): Promise<SearchCandidate[]> {
  try {
    const vqd = await fetchDdgVqd(query, ctx);
    if (!vqd) return [];

    const apiUrl =
      `https://duckduckgo.com/v.js?l=wt-wt&o=json&q=${encodeURIComponent(query)}` +
      `&vqd=${encodeURIComponent(vqd)}&f=,,,,,&p=-1`;

    const { response } = await trackedFetch(
      apiUrl,
      {
        timeoutMs: 8_000,
        headers: {
          Referer: 'https://duckduckgo.com/',
          Accept: 'application/json, text/javascript, */*; q=0.01',
        },
      },
      ctx
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const text = await readLimitedText(response, 800_000);
    const data = JSON.parse(text) as { results?: DdgVideoRow[] };
    const rows = Array.isArray(data.results) ? data.results.slice(0, maxResults) : [];

    const out: SearchCandidate[] = [];
    for (const row of rows) {
      const rawUrl = (row.content || row.embed_url || '').trim();
      if (!rawUrl) continue;
      let parsed: URL;
      try {
        parsed = parseHttpUrlSyntax(rawUrl);
      } catch {
        continue;
      }
      const host = parsed.hostname.replace(/^www\./, '');
      const cleanTitle = cleanDisplayTitle(row.title || '', 'فيديو');
      const publisher = (row.publisher || host).trim();
      const thumb = safeThumb(row.images?.large || row.images?.medium || row.images?.small);
      const kind = inferMediaKindFromUrl(parsed.toString()) ?? 'video';
      const snippet = typeof row.description === 'string' ? row.description.slice(0, 200) : '';

      out.push({
        title: cleanTitle,
        url: parsed.toString(),
        publisher,
        host,
        thumbnail: thumb,
        durationSec: parseDurationText(row.duration),
        translated: isTranslatedText(`${cleanTitle} ${snippet}`),
        isVideo: true,
        mediaKind: kind,
        snippet,
      });
    }
    return out;
  } catch {
    return [];
  }
}

interface BingVrhm {
  murl?: string;
  pgurl?: string;
  vt?: string;
  du?: string;
  thid?: string;
  turl?: string;
  s?: string;
}

async function searchBingVideos(
  query: string,
  maxResults: number,
  ctx: ProviderRunContext
): Promise<SearchCandidate[]> {
  try {
    const url = `https://www.bing.com/videos/search?q=${encodeURIComponent(query)}&FORM=HDRSC4`;
    const { response } = await trackedFetch(
      url,
      {
        timeoutMs: 8_000,
        headers: {
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language': hasArabicText(query) ? 'ar,en-US;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
        },
      },
      ctx
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const html = await readLimitedText(response, 900_000);
    const $ = cheerio.load(html);
    const out: SearchCandidate[] = [];

    $('[vrhm]').each((_, el) => {
      if (out.length >= maxResults) return;
      const raw = $(el).attr('vrhm');
      if (!raw) return;
      let meta: BingVrhm;
      try {
        meta = JSON.parse(raw) as BingVrhm;
      } catch {
        return;
      }
      const targetUrl = (meta.murl || meta.pgurl || '').trim();
      if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return;
      let parsed: URL;
      try {
        parsed = parseHttpUrlSyntax(targetUrl);
      } catch {
        return;
      }
      const host = parsed.hostname.replace(/^www\./, '');
      const cleanTitle = cleanDisplayTitle(meta.vt || '', 'فيديو');
      const thumb =
        safeThumb(meta.turl) ||
        (meta.thid ? safeThumb(`https://th.bing.com/th?id=${encodeURIComponent(meta.thid)}&w=480&h=270&c=7&rs=1&p=0`) : undefined);

      out.push({
        title: cleanTitle,
        url: parsed.toString(),
        publisher: (meta.s || host).trim(),
        host,
        thumbnail: thumb,
        durationSec: parseDurationText(meta.du),
        translated: isTranslatedText(cleanTitle),
        isVideo: true,
        mediaKind: inferMediaKindFromUrl(parsed.toString()) ?? 'video',
      });
    });

    return out;
  } catch {
    return [];
  }
}

function readYtRuns(obj: unknown): string {
  if (!obj || typeof obj !== 'object') return '';
  const rec = obj as { simpleText?: unknown; runs?: Array<{ text?: unknown }> };
  if (typeof rec.simpleText === 'string') return rec.simpleText;
  if (Array.isArray(rec.runs)) {
    return rec.runs.map((r) => (typeof r?.text === 'string' ? r.text : '')).join('');
  }
  return '';
}

async function searchYouTubeHtml(
  query: string,
  maxResults: number,
  ctx: ProviderRunContext
): Promise<SearchCandidate[]> {
  try {
    const hl = hasArabicText(query) ? 'ar' : 'en';
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=${hl}&ucbcb=1`;
    const { response } = await trackedFetch(
      url,
      {
        timeoutMs: 8_000,
        headers: {
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language': hl === 'ar' ? 'ar,en-US;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
        },
      },
      ctx
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const html = await readLimitedText(response, 2_400_000);
    const match = /var ytInitialData = (\{[\s\S]*?\});<\/script>/.exec(html);
    if (!match?.[1]) return [];
    const data = JSON.parse(match[1]) as {
      contents?: {
        twoColumnSearchResultsRenderer?: {
          primaryContents?: {
            sectionListRenderer?: {
              contents?: Array<{
                itemSectionRenderer?: {
                  contents?: Array<{ videoRenderer?: Record<string, unknown> }>;
                };
              }>;
            };
          };
        };
      };
    };

    const sections =
      data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ?? [];
    const out: SearchCandidate[] = [];

    for (const sec of sections) {
      const items = sec?.itemSectionRenderer?.contents ?? [];
      for (const entry of items) {
        if (out.length >= maxResults) return out;
        const vr = entry?.videoRenderer;
        const videoId = typeof vr?.videoId === 'string' ? vr.videoId : '';
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
        const title = cleanDisplayTitle(readYtRuns(vr?.title), 'فيديو YouTube');
        const owner = readYtRuns(vr?.ownerText) || readYtRuns(vr?.longBylineText) || 'YouTube';
        const durText = readYtRuns(vr?.lengthText);
        const snippets = Array.isArray(vr?.detailedMetadataSnippets)
          ? (vr.detailedMetadataSnippets as Array<{ snippetText?: unknown }>)
              .map((s) => readYtRuns(s?.snippetText))
              .join(' ')
          : '';
        const thumbs = (vr?.thumbnail as { thumbnails?: Array<{ url?: string }> } | undefined)?.thumbnails ?? [];
        const thumbUrl = safeThumb(thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`);
        const badges = Array.isArray(vr?.badges)
          ? JSON.stringify(vr.badges)
          : '';
        const hasCc = /"CC"|SUBTITLES|ترجمة/i.test(badges);

        out.push({
          title,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          publisher: owner.trim().slice(0, 48) || 'YouTube',
          host: 'youtube.com',
          thumbnail: thumbUrl,
          durationSec: parseDurationText(durText),
          translated: hasCc || isTranslatedText(`${title} ${snippets}`),
          isVideo: true,
          mediaKind: 'video',
          snippet: snippets.slice(0, 200),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

interface DailymotionRow {
  id?: string;
  title?: string;
  url?: string;
  duration?: number;
  thumbnail_480_url?: string;
  'owner.screenname'?: string;
}

async function searchDailymotionApi(
  query: string,
  maxResults: number,
  ctx: ProviderRunContext
): Promise<SearchCandidate[]> {
  try {
    const cleanQ = hasArabicText(query) ? query : stripLatinDiacritics(query);
    const url =
      `https://api.dailymotion.com/videos?search=${encodeURIComponent(cleanQ)}` +
      `&limit=${Math.min(15, maxResults)}&fields=id,title,url,duration,thumbnail_480_url,owner.screenname`;
    const { response } = await trackedFetch(
      url,
      { timeoutMs: 6_500, headers: { Accept: 'application/json' } },
      ctx
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const text = await readLimitedText(response, 300_000);
    const data = JSON.parse(text) as { list?: DailymotionRow[] };
    const rows = Array.isArray(data.list) ? data.list : [];
    const out: SearchCandidate[] = [];
    for (const row of rows) {
      const targetUrl = row.url || (row.id ? `https://www.dailymotion.com/video/${encodeURIComponent(row.id)}` : '');
      if (!targetUrl) continue;
      let parsed: URL;
      try {
        parsed = parseHttpUrlSyntax(targetUrl);
      } catch {
        continue;
      }
      const title = cleanDisplayTitle(row.title || '', 'فيديو Dailymotion');
      out.push({
        title,
        url: parsed.toString(),
        publisher: (row['owner.screenname'] || 'Dailymotion').trim().slice(0, 48),
        host: 'dailymotion.com',
        thumbnail: safeThumb(row.thumbnail_480_url),
        durationSec: typeof row.duration === 'number' && row.duration > 0 ? Math.round(row.duration) : undefined,
        translated: isTranslatedText(title),
        isVideo: true,
        mediaKind: 'video',
      });
    }
    return out;
  } catch {
    return [];
  }
}

interface ArchiveDoc {
  identifier?: string;
  title?: string;
  description?: string | string[];
  runtime?: string;
}

async function searchArchiveOrg(
  query: string,
  maxResults: number,
  ctx: ProviderRunContext
): Promise<SearchCandidate[]> {
  try {
    const cleanQ = stripLatinDiacritics(query).replace(/["():]/g, ' ').trim();
    if (!cleanQ) return [];
    const url =
      `https://archive.org/advancedsearch.php?q=${encodeURIComponent(`(${cleanQ}) AND mediatype:movies`)}` +
      `&fl[]=identifier,title,description,runtime&rows=${Math.min(8, maxResults)}&output=json`;
    const { response } = await trackedFetch(
      url,
      { timeoutMs: 6_500, headers: { Accept: 'application/json' } },
      ctx
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const text = await readLimitedText(response, 300_000);
    const data = JSON.parse(text) as { response?: { docs?: ArchiveDoc[] } };
    const docs = Array.isArray(data.response?.docs) ? data.response.docs : [];
    const out: SearchCandidate[] = [];
    for (const doc of docs) {
      if (!doc.identifier) continue;
      const desc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
      const title = cleanDisplayTitle(doc.title || doc.identifier, 'فيديو Archive.org');
      const targetUrl = `https://archive.org/details/${encodeURIComponent(doc.identifier)}`;
      out.push({
        title,
        url: targetUrl,
        publisher: 'Archive.org',
        host: 'archive.org',
        thumbnail: safeThumb(`https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`),
        durationSec: parseDurationText(doc.runtime),
        translated: isTranslatedText(`${title} ${desc}`),
        isVideo: true,
        mediaKind: 'video',
        snippet: desc.slice(0, 200),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function searchDuckDuckGoHtml(
  query: string,
  maxResults: number,
  ctx: ProviderRunContext
): Promise<SearchCandidate[]> {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const { response } = await trackedFetch(
      url,
      {
        timeoutMs: 6_500,
        headers: {
          Referer: 'https://duckduckgo.com/',
          Accept: 'text/html,*/*;q=0.8',
        },
      },
      ctx
    );
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const html = await readLimitedText(response, 600_000);
    const $ = cheerio.load(html);
    const out: SearchCandidate[] = [];

    $('.result').each((_, el) => {
      if (out.length >= maxResults) return;
      const $a = $(el).find('a.result__a').first();
      const href = $a.attr('href') || '';
      const rawTitle = $a.text().trim();
      const snippet = $(el).find('.result__snippet').first().text().trim();
      if (!href || !rawTitle) return;

      let target = href;
      if (href.includes('uddg=')) {
        try {
          const u = new URL(href.startsWith('//') ? `https:${href}` : href, 'https://duckduckgo.com');
          const decoded = u.searchParams.get('uddg');
          if (decoded) target = decoded;
        } catch {
          return;
        }
      }
      let parsed: URL;
      try {
        parsed = parseHttpUrlSyntax(target);
      } catch {
        return;
      }
      const host = parsed.hostname.replace(/^www\./, '');
      const cleanTitle = cleanDisplayTitle(rawTitle, 'صفحة موقع');
      const isVid = looksLikeVideoPlatformUrl(parsed.toString());
      out.push({
        title: cleanTitle,
        url: parsed.toString(),
        publisher: host,
        host,
        translated: isTranslatedText(`${cleanTitle} ${snippet}`),
        isVideo: isVid,
        mediaKind: isVid ? (inferMediaKindFromUrl(parsed.toString()) ?? 'video') : 'webpage',
        snippet: snippet.slice(0, 200),
      });
    });

    return out;
  } catch {
    return [];
  }
}

async function searchBingRss(
  query: string,
  maxResults: number,
  tokens: string[],
  ctx: ProviderRunContext
): Promise<SearchCandidate[]> {
  try {
    const isAr = hasArabicText(query);
    const url =
      `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss&count=${Math.min(20, maxResults + 4)}` +
      (isAr ? '&setlang=ar' : '&setlang=en-US&cc=US');
    const { response } = await trackedFetch(
      url,
      {
        timeoutMs: 7_000,
        headers: {
          Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
          'Accept-Language': isAr ? 'ar,en-US;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
        },
      },
      ctx
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const xml = await readLimitedText(response, 500_000);
    const $ = cheerio.load(xml, { xmlMode: true });
    const out: SearchCandidate[] = [];
    const qLower = query.toLowerCase();

    $('channel > item').each((_, el) => {
      if (out.length >= maxResults) return;
      const rawTitle = $(el).find('title').first().text().trim();
      const rawLink = decodeBingRedirect($(el).find('link').first().text().trim());
      const snippet = $(el).find('description').first().text().trim();
      if (!rawTitle || !rawLink) return;

      let parsed: URL;
      try {
        parsed = parseHttpUrlSyntax(rawLink);
      } catch {
        return;
      }
      if (isGenericJunkUrl(parsed.toString(), qLower)) return;
      const host = parsed.hostname.replace(/^www\./, '');
      const cleanTitle = cleanDisplayTitle(rawTitle, 'صفحة موقع');
      const isVid = looksLikeVideoPlatformUrl(parsed.toString());
      const candidate: SearchCandidate = {
        title: cleanTitle,
        url: parsed.toString(),
        publisher: host,
        host,
        translated: isTranslatedText(`${cleanTitle} ${snippet}`),
        isVideo: isVid,
        mediaKind: isVid ? (inferMediaKindFromUrl(parsed.toString()) ?? 'video') : 'webpage',
        snippet: snippet.slice(0, 200),
      };
      // Filter out Bing soft-block generic pages unrelated to the query
      if (tokens.length > 0 && scoreRelevance(candidate, tokens, stripLatinDiacritics(qLower)) === 0) {
        return;
      }
      out.push(candidate);
    });

    return out;
  } catch {
    return [];
  }
}

async function searchWebPages(
  query: string,
  maxResults: number,
  tokens: string[],
  ctx: ProviderRunContext
): Promise<SearchCandidate[]> {
  const [ddg, bing] = await Promise.all([
    searchDuckDuckGoHtml(query, maxResults, ctx),
    searchBingRss(query, maxResults, tokens, ctx),
  ]);
  return [...ddg, ...bing];
}

function normalizeDedupeKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
    if (host === 'youtu.be') {
      const vid = u.pathname.replace(/^\/+/, '').split('/')[0];
      if (vid) return `youtube.com/watch?v=${vid}`;
    }
    if (host === 'youtube.com' && u.pathname === '/watch') {
      const vid = u.searchParams.get('v');
      if (vid) return `youtube.com/watch?v=${vid}`;
    }
    return `${host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

function hostMatchesDomain(urlHost: string, domain: string): boolean {
  const h = urlHost.toLowerCase().replace(/^www\./, '');
  const d = domain.toLowerCase().replace(/^www\./, '');
  return h === d || h.endsWith(`.${d}`);
}

export interface SmartSearchOptions {
  query: string;
  siteDomain?: string;
  sourceUrl?: string;
  preferTranslated?: boolean;
}

async function runSearchPass(
  fixedQuery: string,
  siteDomain: string | undefined,
  preferTranslated: boolean,
  tokens: string[],
  ctx: ProviderRunContext
): Promise<SearchCandidate[]> {
  const isAr = hasArabicText(fixedQuery);
  const asciiQuery = isAr ? fixedQuery : stripLatinDiacritics(fixedQuery);
  const hasTransWord = isTranslatedText(fixedQuery);
  const translatedVariant =
    preferTranslated && !hasTransWord
      ? isAr
        ? `${fixedQuery} مترجم`
        : `${fixedQuery} arabic subtitles`
      : null;

  const tasks: Array<Promise<SearchCandidate[]>> = [];

  const wrapYtDlp = (ytQuery: string): Promise<SearchCandidate[]> =>
    runYtDlpSearch(ytQuery, { forceDirectServer: ctx.forceDirectServer }).then((res) => {
      if (res.viaProxy) ctx.anyViaProxy = true;
      if (res.proxyFallbackUsed) ctx.proxyFallbackUsed = true;
      return res.items.map((r) => {
        const host = new URL(r.url).hostname.replace(/^www\./, '');
        return {
          title: cleanDisplayTitle(r.title, 'فيديو'),
          url: r.url,
          publisher: r.uploader || 'YouTube',
          host,
          thumbnail: r.thumbnail,
          durationSec: r.durationSec,
          translated: r.translated,
          isVideo: true,
          mediaKind: 'video' as MediaKind,
        };
      });
    });

  if (siteDomain) {
    const terms = translatedVariant ? [translatedVariant, fixedQuery] : [fixedQuery];
    for (const term of terms) {
      const scoped = `site:${siteDomain} ${term}`;
      tasks.push(searchDuckDuckGoVideos(scoped, 15, ctx));
      tasks.push(searchBingVideos(scoped, 15, ctx));
      tasks.push(searchWebPages(scoped, 12, tokens, ctx));
    }
    if (hostMatchesDomain(siteDomain, 'youtube.com') || hostMatchesDomain(siteDomain, 'youtu.be')) {
      tasks.push(searchYouTubeHtml(translatedVariant || fixedQuery, 18, ctx));
      tasks.push(wrapYtDlp(`ytsearch12:${translatedVariant || fixedQuery}`));
    } else if (hostMatchesDomain(siteDomain, 'dailymotion.com')) {
      tasks.push(searchDailymotionApi(translatedVariant || fixedQuery, 12, ctx));
    } else if (hostMatchesDomain(siteDomain, 'archive.org')) {
      tasks.push(searchArchiveOrg(fixedQuery, 8, ctx));
    }
  } else {
    // True all-web search across videos & websites without polluting English queries with Arabic suffixes
    tasks.push(searchDuckDuckGoVideos(fixedQuery, 18, ctx));
    tasks.push(searchBingVideos(fixedQuery, 18, ctx));
    tasks.push(searchYouTubeHtml(fixedQuery, 18, ctx));
    tasks.push(searchWebPages(fixedQuery, 10, tokens, ctx));
    tasks.push(searchDailymotionApi(asciiQuery, 8, ctx));
    tasks.push(searchArchiveOrg(asciiQuery, 5, ctx));
    tasks.push(wrapYtDlp(`ytsearch12:${fixedQuery}`));

    if (translatedVariant) {
      tasks.push(searchDuckDuckGoVideos(translatedVariant, 12, ctx));
      tasks.push(searchYouTubeHtml(translatedVariant, 12, ctx));
      tasks.push(searchBingVideos(translatedVariant, 10, ctx));
    }
    if (isAr) {
      tasks.push(searchWebPages(`${fixedQuery} مشاهدة وتحميل`, 8, tokens, ctx));
    } else if (asciiQuery !== fixedQuery) {
      tasks.push(searchDuckDuckGoVideos(asciiQuery, 10, ctx));
    }
  }

  const settled = await Promise.allSettled(tasks);
  const all: SearchCandidate[] = [];
  for (const s of settled) {
    if (s.status === 'fulfilled') all.push(...s.value);
  }
  return all;
}

export async function searchVideosSmart(options: SmartSearchOptions): Promise<ExtractResponse> {
  const originalQuery = options.query.trim();
  const preferTranslated = options.preferTranslated !== false;
  const fixedQuery = sanitizeAndFixTitle(originalQuery) || originalQuery;
  const siteDomain = options.siteDomain ? cleanDomain(options.siteDomain) : undefined;

  if (siteDomain) {
    // Validate domain syntax & block private/internal networks
    await assertSafePublicUrl(`https://${siteDomain}`);
  }

  const tokens = extractMeaningfulTokens(fixedQuery);
  const normalizedQuery = stripLatinDiacritics(fixedQuery.toLowerCase());

  const candidates: SearchCandidate[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: SearchCandidate) => {
    if (siteDomain && !hostMatchesDomain(item.host, siteDomain)) return;
    if (isGenericJunkUrl(item.url, normalizedQuery)) return;
    const key = normalizeDedupeKey(item.url);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(item);
  };

  const ctx: ProviderRunContext = {
    forceDirectServer: false,
    anyViaProxy: false,
    proxyFallbackUsed: false,
  };

  const firstPass = await runSearchPass(fixedQuery, siteDomain, preferTranslated, tokens, ctx);
  firstPass.forEach(pushUnique);

  // If the configured proxy succeeded at TCP level but search engines blocked/captcha'd its IP (0 results),
  // retry once via the server's direct IP unless PROXY_STRICT=true.
  let retriedWithoutProxy = false;
  if (candidates.length === 0 && ctx.anyViaProxy && !getProxyStrict()) {
    retriedWithoutProxy = true;
    const retryCtx: ProviderRunContext = {
      forceDirectServer: true,
      anyViaProxy: false,
      proxyFallbackUsed: true,
    };
    const retryPass = await runSearchPass(fixedQuery, siteDomain, preferTranslated, tokens, retryCtx);
    retryPass.forEach(pushUnique);
    if (candidates.length > 0) {
      ctx.proxyFallbackUsed = true;
    }
  }

  // Fallback for site-scoped search: scrape the site directly if search engines returned nothing
  if (siteDomain && candidates.length === 0) {
    try {
      const targetPage = options.sourceUrl || `https://${siteDomain}`;
      const scraped = await scrapePageForSearch(targetPage);
      const qLower = fixedQuery.toLowerCase();
      for (const it of scraped) {
        const haystack = stripLatinDiacritics(`${it.title} ${it.url}`.toLowerCase());
        const matched =
          !qLower ||
          haystack.includes(normalizedQuery) ||
          tokens.some((w) => haystack.includes(w));
        if (!matched) continue;
        const host = new URL(it.url).hostname.replace(/^www\./, '');
        pushUnique({
          title: it.title,
          url: it.url,
          publisher: host,
          host,
          thumbnail: it.thumbnail,
          durationSec: it.durationSec,
          translated: isTranslatedText(it.title),
          isVideo: it.mediaKind !== 'webpage',
          mediaKind: it.mediaKind,
        });
      }
    } catch {
      // Ignore direct scrape failure
    }
  }

  // Sort: translated first (when enabled), then relevance score, then videos before general webpages
  const scored = candidates.map((item, idx) => ({
    item,
    idx,
    score: scoreRelevance(item, tokens, normalizedQuery),
  }));
  scored.sort((a, b) => {
    if (preferTranslated && a.item.translated !== b.item.translated) {
      return a.item.translated ? -1 : 1;
    }
    if (b.score !== a.score) return b.score - a.score;
    if (a.item.isVideo !== b.item.isVideo) {
      return a.item.isVideo ? -1 : 1;
    }
    return a.idx - b.idx;
  });

  const limited = scored.slice(0, 80).map((s) => s.item);
  const method = siteDomain ? 'search-site' : 'search-all';
  const sourceUrl = siteDomain ? options.sourceUrl || `https://${siteDomain}` : fixedQuery;
  const hostLabel = siteDomain || 'كل المواقع';

  let warning: string | undefined;
  const configWarn = getProxyConfigWarning();
  if (candidates.length === 0 && hasOutboundProxyConfigured() && getProxyStrict()) {
    warning =
      'لم يتم العثور على نتائج لأن البروكسي الصادر قد يكون متعطلاً أو محجوباً مع تفعيل PROXY_STRICT=true. تحقق من OUTBOUND_PROXY_URL أو اجعل PROXY_STRICT=false.';
  } else if (ctx.proxyFallbackUsed || retriedWithoutProxy) {
    warning =
      'تعذر البحث عبر البروكسي الصادر (أو تم حجبه من محركات البحث)، فتم التنفيذ عبر اتصال الخادم المباشر — عنوان IP جهازك ما يزال مخفياً.';
  } else if (configWarn) {
    warning = configWarn;
  }

  let siteItem: VideoItem | undefined;
  if (siteDomain) {
    const siteHref = options.sourceUrl || `https://${siteDomain}`;
    siteItem = mediaCache.saveVideo({
      title: siteDomain,
      url: siteHref,
      streamUrl: siteHref,
      referer: siteHref,
      host: siteDomain,
      isVideo: false,
      translated: false,
      mediaKind: 'webpage',
      method,
    });
  }

  const playlist = mediaCache.savePlaylist({
    title: siteDomain ? `نتائج «${fixedQuery}» داخل ${siteDomain}` : `نتائج البحث: ${fixedQuery}`,
    sourceUrl,
    host: hostLabel,
    method,
    itemIds: [],
    totalCount: 0,
    siteItemId: siteItem?.id,
    searchMeta: {
      originalQuery,
      fixedQuery,
      siteDomain,
      preferTranslated,
    },
    warning,
  });

  const savedItems: VideoItem[] = limited.map((cand, idx) => {
    const saved = mediaCache.saveVideo({
      title: cand.title,
      url: cand.url,
      publisher: cand.publisher,
      host: cand.host,
      thumbnail: cand.thumbnail,
      durationSec: cand.durationSec,
      isVideo: cand.isVideo,
      translated: cand.translated,
      mediaKind: cand.mediaKind,
      method,
      playlistId: playlist.id,
      playlistIndex: idx,
    });
    playlist.itemIds.push(saved.id);
    return saved;
  });
  playlist.totalCount = savedItems.length;

  const publicSite = siteItem ? toPublicVideoItem(siteItem, true) : undefined;
  return {
    kind: 'search',
    method,
    sourceUrl,
    host: hostLabel,
    warning,
    siteItem: publicSite,
    playlist: {
      id: playlist.id,
      title: playlist.title,
      totalCount: playlist.totalCount,
      watchPath: `/watch?list=${encodeURIComponent(playlist.id)}`,
      siteItem: publicSite,
      searchMeta: playlist.searchMeta,
      warning,
      items: savedItems.map((it) => toPublicVideoItem(it, false)),
    },
  };
}
