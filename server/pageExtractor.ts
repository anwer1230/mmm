import * as cheerio from 'cheerio';
import {
  UrlValidationError,
  assertSafePublicUrl,
  parseHttpUrlSyntax,
  readLimitedText,
  safeFetch,
} from './security.ts';

const MAX_PAGE_BYTES = 2 * 1024 * 1024; // 2 MB HTML ceiling
const MAX_EXTRACTED_TEXT_CHARS = 120_000;
const MAX_EXTRACTED_LINKS = 25;

export interface ExtractedLink {
  label: string;
  url: string;
}

export interface ExtractedPageContent {
  url: string;
  finalUrl: string;
  host: string;
  title: string;
  description: string;
  text: string;
  formattedFullText: string;
  links: ExtractedLink[];
  hasVideoHints: boolean;
}

function normalizeWhitespace(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function resolveSafeHttpUrl(href: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(href, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    if (resolved.username || resolved.password) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/**
 * Safely fetch and extract readable text, metadata, and links from any public web page.
 * Validates URL syntax, blocks private/internal IPs (SSRF), and respects configured outbound proxies.
 */
export async function extractPageContent(rawUrl: string): Promise<ExtractedPageContent> {
  const parsedSyntax = parseHttpUrlSyntax(rawUrl);
  const safeTarget = await assertSafePublicUrl(parsedSyntax.toString());

  const { response: res, finalUrl: fetchedFinalUrl } = await safeFetch(safeTarget.toString(), {
    timeoutMs: 18_000,
    maxRedirects: 5,
    headers: {
      Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
      'Accept-Language': 'ar,en;q=0.9',
    },
  });

  if (!res.ok) {
    throw new UrlValidationError(`تعذر فتح هذا الرابط (HTTP ${res.status}).`, res.status >= 400 && res.status < 500 ? res.status : 502);
  }

  const finalUrl = fetchedFinalUrl || res.url || safeTarget.toString();
  const host = (() => {
    try {
      return new URL(finalUrl).hostname.replace(/^www\./i, '');
    } catch {
      return safeTarget.hostname;
    }
  })();

  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  // Plain-text / JSON / Markdown / XML responses
  if (
    contentType.startsWith('text/plain') ||
    contentType.includes('application/json') ||
    contentType.includes('text/markdown') ||
    contentType.includes('text/csv')
  ) {
    const rawBody = (await readLimitedText(res, MAX_PAGE_BYTES)).slice(0, MAX_EXTRACTED_TEXT_CHARS).trim();
    return {
      url: parsedSyntax.toString(),
      finalUrl,
      host,
      title: host,
      description: '',
      text: rawBody,
      formattedFullText: `العنوان: ${host}\nالرابط: ${finalUrl}\n\n${rawBody}`,
      links: [],
      hasVideoHints: false,
    };
  }

  if (!contentType.includes('html') && !contentType.includes('xml') && contentType !== '') {
    throw new UrlValidationError(
      'هذا الرابط لا يشير إلى صفحة نصية أو ويب (قد يكون ملفاً مباشراً أو فيديو). جرب إرساله مباشرة كرابط فيديو.',
      415
    );
  }

  const html = await readLimitedText(res, MAX_PAGE_BYTES);
  const $ = cheerio.load(html);

  const hasVideoHints =
    $('video, source[type^="video"], meta[property="og:video"], meta[property="og:video:url"], iframe[src*="youtube"], iframe[src*="vimeo"], iframe[src*="dailymotion"], iframe[src*="player"]').length > 0;

  const title = normalizeWhitespace(
    $('meta[property="og:title"]').attr('content') ||
      $('meta[name="twitter:title"]').attr('content') ||
      $('title').first().text() ||
      $('h1').first().text() ||
      host
  ).slice(0, 240);

  const description = normalizeWhitespace(
    $('meta[property="og:description"]').attr('content') ||
      $('meta[name="description"]').attr('content') ||
      $('meta[name="twitter:description"]').attr('content') ||
      ''
  ).slice(0, 600);

  // Collect useful outbound/internal links before stripping boilerplate
  const links: ExtractedLink[] = [];
  const seenLinks = new Set<string>();
  $('a[href]').each((_, el) => {
    if (links.length >= MAX_EXTRACTED_LINKS) return false;
    const href = $(el).attr('href')?.trim() || '';
    if (!href || href.startsWith('#') || href.startsWith('javascript:') || href.startsWith('mailto:')) {
      return;
    }
    const resolved = resolveSafeHttpUrl(href, finalUrl);
    if (!resolved || seenLinks.has(resolved)) return;
    const label = normalizeWhitespace($(el).text()).slice(0, 80);
    if (!label || label.length < 2) return;
    seenLinks.add(resolved);
    links.push({ label, url: resolved });
  });

  // Remove non-content elements for clean readable text extraction
  $('script, style, noscript, svg, canvas, iframe, template, form[action*="search"]').remove();

  // Prefer semantic main article container if substantial
  const preferredRoot = $('article, main, [role="main"]').first();
  const rootHtml =
    preferredRoot.length > 0 && normalizeWhitespace(preferredRoot.text()).length >= 200
      ? preferredRoot.html() || ''
      : $('body').length > 0
        ? $('body').html() || ''
        : $.root().html() || '';

  const $body = cheerio.load(rootHtml);
  // Add newlines around block elements so paragraphs and headings stay cleanly separated
  $body('h1, h2, h3, h4, h5, h6, p, li, tr, br, blockquote, pre, section, div').each((_, el) => {
    const tag = el.tagName?.toLowerCase() || '';
    if (tag === 'br') {
      $body(el).replaceWith('\n');
    } else if (tag === 'li') {
      $body(el).prepend('\n• ');
      $body(el).append('\n');
    } else if (tag.startsWith('h')) {
      $body(el).prepend('\n\n');
      $body(el).append('\n');
    } else if (tag === 'p' || tag === 'blockquote' || tag === 'pre' || tag === 'tr') {
      $body(el).append('\n\n');
    }
  });

  const bodyText = normalizeWhitespace($body.root().text()).slice(0, MAX_EXTRACTED_TEXT_CHARS);

  const sections: string[] = [];
  sections.push(`العنوان: ${title}`);
  sections.push(`الرابط: ${finalUrl}`);
  if (description && !bodyText.includes(description)) {
    sections.push(`الوصف: ${description}`);
  }
  if (bodyText) {
    sections.push(bodyText);
  }
  if (links.length > 0) {
    sections.push(
      'أبرز الروابط داخل الصفحة:\n' + links.slice(0, 15).map((l, i) => `${i + 1}. ${l.label} — ${l.url}`).join('\n')
    );
  }

  return {
    url: parsedSyntax.toString(),
    finalUrl,
    host,
    title,
    description,
    text: bodyText || description || title,
    formattedFullText: sections.join('\n\n').slice(0, MAX_EXTRACTED_TEXT_CHARS),
    links,
    hasVideoHints,
  };
}
