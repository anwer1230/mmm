export const ARABIC_TRANSLATION_KEYWORDS = [
  'مترجم',
  'مترجمة',
  'ترجمة',
  'مدبلج',
  'مدبلجة',
] as const;

export const LATIN_TRANSLATION_KEYWORDS = [
  'sub',
  'subbed',
  'subtitle',
  'subtitles',
  'translated',
  'ar',
  'arabic',
] as const;

export const TRANSLATION_KEYWORDS = [
  ...ARABIC_TRANSLATION_KEYWORDS,
  ...LATIN_TRANSLATION_KEYWORDS,
] as const;

const LATIN_KEYWORD_REGEX = new RegExp(
  `\\b(?:${LATIN_TRANSLATION_KEYWORDS.join('|')})\\b`,
  'i'
);

export const COMMON_FIXES: Record<string, string> = {
  فلم: 'فيلم',
  افلام: 'أفلام',
  مترجمم: 'مترجم',
  مترجمه: 'مترجمة',
  حلقات: 'حلقة',
  موسم: 'سيزون',
  مسلسسل: 'مسلسل',
};

const NOISE_CHARS_REGEX = /[\[\]\(\)\{\}_|*~`^#"«»“”‘’]+/g;
const ARABIC_CHAR_REGEX = /[\u0600-\u06FF]/;
const BARE_DOMAIN_REGEX =
  /^(?:(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}|(?:\d{1,3}\.){3}\d{1,3}|localhost)(?::\d{1,5})?(?:\/[^\s]*)?$/;
const LOCAL_HOST_NAMES = new Set(['localhost', 'metadata', 'ip6-localhost', 'ip6-loopback']);

/**
 * Clean noise symbols, normalize Unicode (NFKC), and apply common Arabic/English fixes.
 */
export function sanitizeAndFixTitle(rawText: string): string {
  if (!rawText) return '';
  let text = rawText.normalize('NFKC');
  text = text.replace(NOISE_CHARS_REGEX, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  const fixedWords = text
    .split(' ')
    .map((raw) => raw.replace(/^'+|'+$/g, ''))
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(COMMON_FIXES, lower)) {
        return COMMON_FIXES[lower];
      }
      // Collapse characters repeated 3+ times to at most 2, then re-check common fixes
      const collapsed = word.replace(/(.)\1{2,}/gu, '$1$1');
      const collapsedLower = collapsed.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(COMMON_FIXES, collapsedLower)) {
        return COMMON_FIXES[collapsedLower];
      }
      return collapsed;
    });

  return fixedWords.join(' ').trim();
}

export function hasArabicText(text: string): boolean {
  return ARABIC_CHAR_REGEX.test(text);
}

/**
 * Strip Latin accent marks (e.g. "Mamá También" -> "Mama Tambien") without touching Arabic characters.
 */
export function stripLatinDiacritics(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'full', 'movie', 'video',
  'watch', 'online', 'free', 'hd', '1080p', '720p', '480p', 'sub', 'subtitles',
  'subtitle', 'arabic', 'english', 'فيلم', 'فلم', 'مقطع', 'فيديو', 'مترجم',
  'مترجمة', 'مدبلج', 'كامل', 'مشاهدة', 'تحميل', 'اون', 'لاين', 'من', 'في', 'على',
]);

export function extractMeaningfulTokens(query: string): string[] {
  const normalized = stripLatinDiacritics(query.toLowerCase()).replace(/[^\p{L}\p{N}\s]+/gu, ' ');
  const all = normalized.split(/\s+/).filter((t) => t.length >= 2);
  const meaningful = all.filter((t) => !STOP_WORDS.has(t));
  return meaningful.length > 0 ? [...new Set(meaningful)] : [...new Set(all)];
}

export const cleanAndFixQuery = sanitizeAndFixTitle;

/**
 * Check if a string is a direct URL or a bare website domain (e.g. example.com or vimeo.com/123).
 */
export function normalizeSiteOrUrl(raw: string): string | null {
  const cleaned = raw.trim().replace(/[.,);\]>]+$/, '');
  if (!cleaned || /\s/.test(cleaned)) return null;
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  if (BARE_DOMAIN_REGEX.test(cleaned)) {
    return `https://${cleaned}`;
  }
  return null;
}

export function cleanDomain(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .split('?')[0]
    .split('#')[0]
    .toLowerCase()
    .replace(/:\d+$/, '');
  return trimmed.replace(/^www\./, '');
}

export function isTranslatedText(text?: string | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  for (const kw of ARABIC_TRANSLATION_KEYWORDS) {
    if (lower.includes(kw)) return true;
  }
  return LATIN_KEYWORD_REGEX.test(lower);
}

export interface MetadataLike {
  subtitles?: Record<string, unknown> | null;
  automatic_captions?: Record<string, unknown> | null;
  description?: string | null;
}

export function isTranslatedEntry(title?: string | null, info?: MetadataLike | null): boolean {
  if (isTranslatedText(title)) return true;
  if (info && typeof info === 'object') {
    const subs = info.subtitles && typeof info.subtitles === 'object' ? info.subtitles : null;
    const autoCaps =
      info.automatic_captions && typeof info.automatic_captions === 'object'
        ? info.automatic_captions
        : null;
    if (subs && Object.keys(subs).length > 0) return true;
    if (subs && ('ar' in subs || Object.keys(subs).some((k) => k.toLowerCase().startsWith('ar')))) {
      return true;
    }
    if (
      autoCaps &&
      ('ar' in autoCaps || Object.keys(autoCaps).some((k) => k.toLowerCase().startsWith('ar')))
    ) {
      return true;
    }
    if (typeof info.description === 'string' && isTranslatedText(info.description)) {
      return true;
    }
  }
  return false;
}

export type ParsedSmartInput =
  | { kind: 'url'; url: string }
  | { kind: 'site-search'; query: string; siteDomain: string; sourceUrl?: string }
  | { kind: 'web-search'; query: string };

/**
 * Route any user text across all 6 supported input forms:
 * 1) Full URL alone: https://example.com/...
 * 2) Bare domain alone: example.com or vimeo.com/channels
 * 3) Full URL followed by search text: https://example.com اسم المقطع
 * 4) Bare domain followed by search text: example.com اسم المقطع
 * 5) site:domain query
 * 6) query | domain
 * 7) Plain text name/query -> all-web search
 */
export function parseSmartInput(rawText: string): ParsedSmartInput {
  const trimmed = rawText.trim();

  // Case 1 & 3: Contains an explicit http(s):// URL
  const urlMatch = /https?:\/\/\S+/i.exec(trimmed);
  if (urlMatch) {
    const url = urlMatch[0].replace(/[.,);\]>]+$/, '');
    const extra = trimmed.replace(urlMatch[0], '').trim();
    if (extra) {
      try {
        const domain = cleanDomain(new URL(url).hostname);
        if (domain) {
          return { kind: 'site-search', query: extra, siteDomain: domain, sourceUrl: url };
        }
      } catch {
        // Fall through to URL handling
      }
    }
    return { kind: 'url', url };
  }

  // Case 2: Bare domain alone (no spaces)
  const bareSingle = normalizeSiteOrUrl(trimmed);
  if (bareSingle) {
    return { kind: 'url', url: bareSingle };
  }

  // Case 5: site:domain query
  const siteMatch = /(?:^|\s)site:([^\s]+)\s+(.+)/i.exec(trimmed);
  if (siteMatch) {
    const domain = cleanDomain(siteMatch[1]);
    const prefix = trimmed.slice(0, siteMatch.index).trim();
    const rest = siteMatch[2].trim();
    const query = [prefix, rest].filter(Boolean).join(' ').trim();
    if (domain && query) {
      return { kind: 'site-search', query, siteDomain: domain };
    }
  }

  // Case 6: query | domain
  if (trimmed.includes('|')) {
    const [left, right] = trimmed.split('|', 2);
    const query = (left ?? '').trim();
    const domain = cleanDomain(right ?? '');
    if (query && domain && !/\s/.test(domain) && (domain.includes('.') || LOCAL_HOST_NAMES.has(domain))) {
      return { kind: 'site-search', query, siteDomain: domain };
    }
  }

  // Case 4: Bare domain as first token followed by search query (e.g. "vimeo.com nature")
  const spaceIdx = trimmed.indexOf(' ');
  if (spaceIdx > 0) {
    const firstToken = trimmed.slice(0, spaceIdx).trim();
    const remainder = trimmed.slice(spaceIdx + 1).trim();
    if (BARE_DOMAIN_REGEX.test(firstToken) && remainder) {
      const domain = cleanDomain(firstToken);
      if (domain) {
        return {
          kind: 'site-search',
          query: remainder,
          siteDomain: domain,
          sourceUrl: `https://${firstToken}`,
        };
      }
    }
  }

  // Case 7: Plain text query -> all-web search
  return { kind: 'web-search', query: trimmed };
}

export function parseDurationText(raw?: string | number | null): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  if (typeof raw !== 'string') return undefined;
  const parts = raw
    .trim()
    .split(':')
    .map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}
