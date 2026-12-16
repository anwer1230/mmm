import * as cheerio from 'cheerio';
import { mediaCache, toPublicVideoItem } from './cache.ts';
import {
  inferMediaKindFromUrl,
  runYtDlpSearch,
  scrapePageForSearch,
} from './extractor.ts';
import {
  cleanDomain,
  isTranslatedText,
  parseDurationText,
  sanitizeAndFixTitle,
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
}

const KNOWN_VIDEO_PAGE_HOSTS = [
  /(^|\.)youtube\.com$/i,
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
  /(^|\.)twitch\.tv$/i,
  /(^|\.)facebook\.com\/watch/i,
  /(^|\.)instagram\.com\/reel/i,
];

function looksLikeVideoPlatformUrl(rawUrl: string): boolean {
  if (inferMediaKindFromUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (KNOWN_VIDEO_PAGE_HOSTS.some((re) => re.test(host))) {
      if (host.includes('youtube.com') && !/\/(watch|shorts|live|embed)\b/i.test(parsed.pathname)) {
        return false;
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function safeThumb(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol === 'https:' || u.protocol === 'http:') {
      parseHttpUrlSyntax(u.toString());
      return u.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const vqdCache = new Map<string, { vqd: string; expiresAt: number }>();

async function fetchDdgVqd(query: string): Promise<string | null> {
  const key = query.toLowerCase().trim();
  const cached = vqdCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.vqd;

  try {
    const url = `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
    const { response } = await safeFetch(url, {
      method: 'GET',
      timeoutMs: 8_000,
      headers: { Accept: 'text/html,*/*;q=0.8' },
    });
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

async function searchDuckDuckGoVideos(query: string, maxResults = 10): Promise<SearchCandidate[]> {
  try {
    const vqd = await fetchDdgVqd(query);
    if (!vqd) return [];

    const apiUrl =
      `https://duckduckgo.com/v.js?l=wt-wt&o=json&q=${encodeURIComponent(query)}` +
      `&vqd=${encodeURIComponent(vqd)}&f=,,,,,&p=-1`;

    const { response } = await safeFetch(apiUrl, {
      method: 'GET',
      timeoutMs: 9_000,
      headers: {
        Referer: 'https://duckduckgo.com/',
        Accept: 'application/json, text/javascript, */*; q=0.01',
      },
    });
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
      const cleanTitle = sanitizeAndFixTitle(row.title || '') || 'فيديو';
      const publisher = (row.publisher || host).trim();
      const thumb = safeThumb(row.images?.large || row.images?.medium || row.images?.small);
      const kind = inferMediaKindFromUrl(parsed.toString()) ?? (looksLikeVideoPlatformUrl(parsed.toString()) ? 'video' : 'video');
      const translated = isTranslatedText(`${cleanTitle} ${row.description || ''}`);

      out.push({
        title: cleanTitle,
        url: parsed.toString(),
        publisher,
        host,
        thumbnail: thumb,
        durationSec: parseDurationText(row.duration),
        translated,
        isVideo: true,
        mediaKind: kind,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function searchDuckDuckGoHtml(query: string, maxResults = 8): Promise<SearchCandidate[]> {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const { response } = await safeFetch(url, {
      method: 'GET',
      timeoutMs: 7_000,
      headers: {
        Referer: 'https://duckduckgo.com/',
        Accept: 'text/html,*/*;q=0.8',
      },
    });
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
      const cleanTitle = sanitizeAndFixTitle(rawTitle) || 'صفحة موقع';
      const isVid = looksLikeVideoPlatformUrl(parsed.toString());
      out.push({
        title: cleanTitle,
        url: parsed.toString(),
        publisher: host,
        host,
        translated: isTranslatedText(`${cleanTitle} ${snippet}`),
        isVideo: isVid,
        mediaKind: isVid ? (inferMediaKindFromUrl(parsed.toString()) ?? 'video') : 'webpage',
      });
    });

    return out;
  } catch {
    return [];
  }
}

async function searchBingRss(query: string, maxResults = 8): Promise<SearchCandidate[]> {
  try {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss`;
    const { response } = await safeFetch(url, {
      method: 'GET',
      timeoutMs: 8_000,
      headers: { Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8' },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const xml = await readLimitedText(response, 500_000);
    const $ = cheerio.load(xml, { xmlMode: true });
    const out: SearchCandidate[] = [];

    $('channel > item').each((_, el) => {
      if (out.length >= maxResults) return;
      const rawTitle = $(el).find('title').first().text().trim();
      const rawLink = $(el).find('link').first().text().trim();
      const snippet = $(el).find('description').first().text().trim();
      if (!rawTitle || !rawLink) return;

      let parsed: URL;
      try {
        parsed = parseHttpUrlSyntax(rawLink);
      } catch {
        return;
      }
      const host = parsed.hostname.replace(/^www\./, '');
      if (host === 'bing.com') return;
      const cleanTitle = sanitizeAndFixTitle(rawTitle) || 'صفحة موقع';
      const isVid = looksLikeVideoPlatformUrl(parsed.toString());
      out.push({
        title: cleanTitle,
        url: parsed.toString(),
        publisher: host,
        host,
        translated: isTranslatedText(`${cleanTitle} ${snippet}`),
        isVideo: isVid,
        mediaKind: isVid ? (inferMediaKindFromUrl(parsed.toString()) ?? 'video') : 'webpage',
      });
    });

    return out;
  } catch {
    return [];
  }
}

async function searchWebPages(query: string, maxResults = 8): Promise<SearchCandidate[]> {
  const ddg = await searchDuckDuckGoHtml(query, maxResults);
  if (ddg.length > 0) return ddg;
  return searchBingRss(query, maxResults);
}

function normalizeDedupeKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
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

export async function searchVideosSmart(options: SmartSearchOptions): Promise<ExtractResponse> {
  const originalQuery = options.query.trim();
  const preferTranslated = options.preferTranslated !== false;
  const fixedQuery = sanitizeAndFixTitle(originalQuery) || originalQuery;
  const siteDomain = options.siteDomain ? cleanDomain(options.siteDomain) : undefined;

  if (siteDomain) {
    // Validate domain syntax & block private/internal networks
    await assertSafePublicUrl(`https://${siteDomain}`);
  }

  const hasTransWord = isTranslatedText(fixedQuery);
  const queriesToRun =
    preferTranslated && !hasTransWord ? [`${fixedQuery} مترجم`, fixedQuery] : [fixedQuery];

  const candidates: SearchCandidate[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: SearchCandidate) => {
    if (siteDomain && !hostMatchesDomain(item.host, siteDomain)) return;
    const key = normalizeDedupeKey(item.url);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(item);
  };

  if (siteDomain) {
    // Scoped search inside the requested website: DDG Videos + Web + ytsearch15
    const tasks: Array<Promise<SearchCandidate[]>> = [];
    for (const term of queriesToRun) {
      tasks.push(searchDuckDuckGoVideos(`site:${siteDomain} ${term}`, 12));
      tasks.push(searchWebPages(`site:${siteDomain} ${term}`, 10));
      tasks.push(
        runYtDlpSearch(`ytsearch15:site:${siteDomain} ${term}`).then((rows) =>
          rows.map((r) => {
            const host = new URL(r.url).hostname.replace(/^www\./, '');
            return {
              title: r.title,
              url: r.url,
              publisher: r.uploader || host,
              host,
              thumbnail: r.thumbnail,
              durationSec: r.durationSec,
              translated: r.translated,
              isVideo: true,
              mediaKind: 'video' as MediaKind,
            };
          })
        )
      );
    }

    const settled = await Promise.allSettled(tasks);
    for (const s of settled) {
      if (s.status === 'fulfilled') s.value.forEach(pushUnique);
    }

    // Fallback: scrape the site directly if search engines returned nothing
    if (candidates.length === 0) {
      try {
        const targetPage = options.sourceUrl || `https://${siteDomain}`;
        const scraped = await scrapePageForSearch(targetPage);
        const qLower = fixedQuery.toLowerCase();
        const words = qLower.split(/\s+/).filter((w) => w.length >= 2);
        for (const it of scraped) {
          const haystack = `${it.title} ${it.url}`.toLowerCase();
          const matched = !qLower || haystack.includes(qLower) || words.some((w) => haystack.includes(w));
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
            isVideo: true,
            mediaKind: it.mediaKind,
          });
        }
      } catch {
        // Ignore direct scrape failure
      }
    }
  } else {
    // All-web search across ALL websites & platforms: DDG Videos + Web ("مشاهدة وتحميل") + ytsearch15
    const tasks: Array<Promise<SearchCandidate[]>> = [];
    for (const q of queriesToRun) {
      tasks.push(searchDuckDuckGoVideos(q, 10));
      tasks.push(searchWebPages(`${q} مشاهدة وتحميل`, 8));
      tasks.push(
        runYtDlpSearch(`ytsearch15:${q}`).then((rows) =>
          rows.map((r) => {
            const host = new URL(r.url).hostname.replace(/^www\./, '');
            return {
              title: r.title,
              url: r.url,
              publisher: r.uploader || 'YouTube',
              host,
              thumbnail: r.thumbnail,
              durationSec: r.durationSec,
              translated: r.translated,
              isVideo: true,
              mediaKind: 'video' as MediaKind,
            };
          })
        )
      );
    }

    const settled = await Promise.allSettled(tasks);
    for (const s of settled) {
      if (s.status === 'fulfilled') s.value.forEach(pushUnique);
    }
  }

  // Sort: translated first (when enabled), then direct videos before general webpages
  candidates.sort((a, b) => {
    if (preferTranslated && a.translated !== b.translated) {
      return a.translated ? -1 : 1;
    }
    if (a.isVideo !== b.isVideo) {
      return a.isVideo ? -1 : 1;
    }
    return 0;
  });

  const limited = candidates.slice(0, 80);
  const method = siteDomain ? 'search-site' : 'search-all';
  const sourceUrl = siteDomain ? options.sourceUrl || `https://${siteDomain}` : fixedQuery;
  const hostLabel = siteDomain || 'كل المواقع';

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
    siteItem: publicSite,
    playlist: {
      id: playlist.id,
      title: playlist.title,
      totalCount: playlist.totalCount,
      watchPath: `/watch?list=${encodeURIComponent(playlist.id)}`,
      siteItem: publicSite,
      searchMeta: playlist.searchMeta,
      items: savedItems.map((it) => toPublicVideoItem(it, false)),
    },
  };
}
