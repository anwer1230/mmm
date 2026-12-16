import type { ExtractionMethod, MediaKind } from '../types';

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

export function methodLabel(method: ExtractionMethod): string {
  switch (method) {
    case 'direct-media':
      return 'رابط ملف مباشر';
    case 'ytdlp':
      return 'محرك yt-dlp';
    case 'html-scrape':
      return 'فحص كود HTML';
    case 'webpage-fallback':
      return 'وضع تصفح الصفحة';
    case 'search-all':
      return 'بحث شامل في كل المواقع';
    case 'search-site':
      return 'بحث داخل موقع محدد';
  }
}

export function mediaKindLabel(kind: MediaKind): string {
  switch (kind) {
    case 'mp4':
      return 'MP4';
    case 'hls':
      return 'بث HLS (m3u8)';
    case 'dash':
      return 'بث DASH (mpd)';
    case 'video':
      return 'فيديو';
    case 'embed':
      return 'مشغل مضمّن';
    case 'webpage':
      return 'صفحة ويب';
  }
}

export function isSafeHttpUrl(raw?: string): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function extractUrlFromText(input: string): string {
  const trimmed = input.trim();
  const match = /https?:\/\/\S+/i.exec(trimmed);
  if (match) return match[0].replace(/[.,);\]>]+$/, '');
  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return 'الآن';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `منذ ${diffMin} د`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `منذ ${diffHr} س`;
  const diffDay = Math.floor(diffHr / 24);
  return `منذ ${diffDay} ي`;
}
