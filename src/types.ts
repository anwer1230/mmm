export type Quality = 'medium' | 'high';

export type ExtractionMethod =
  | 'ytdlp'
  | 'html-scrape'
  | 'direct-media'
  | 'webpage-fallback'
  | 'search-all'
  | 'search-site';

export type MediaKind = 'mp4' | 'hls' | 'dash' | 'video' | 'webpage' | 'embed';

export type NavTab = 'browser' | 'audit' | 'code' | 'setup';

export interface SearchMeta {
  originalQuery: string;
  fixedQuery: string;
  siteDomain?: string;
  preferTranslated: boolean;
}

export interface PublicVideoItem {
  id: string;
  title: string;
  url: string;
  streamUrl?: string;
  proxyStreamUrl?: string;
  thumbnail?: string;
  durationSec?: number;
  uploader?: string;
  publisher?: string;
  host: string;
  isVideo: boolean;
  translated: boolean;
  mediaKind: MediaKind;
  method: ExtractionMethod;
  playlistId?: string;
  playlistIndex?: number;
  watchPath: string;
}

export interface PublicPlaylist {
  id: string;
  title: string;
  totalCount: number;
  watchPath: string;
  siteItem?: PublicVideoItem;
  searchMeta?: SearchMeta;
  items: PublicVideoItem[];
}

export interface ExtractResponse {
  kind: 'single' | 'playlist' | 'webpage' | 'search';
  method: ExtractionMethod;
  sourceUrl: string;
  host: string;
  warning?: string;
  item?: PublicVideoItem;
  siteItem?: PublicVideoItem;
  playlist?: PublicPlaylist;
}

export interface BotRuntimeStatus {
  configured: boolean;
  running: boolean;
  mode: 'polling' | 'webhook' | 'disabled';
  username: string;
  botLink: string;
  baseUrl: string | null;
  webhookActive: boolean;
  lastError: string | null;
  engines: {
    ytdlpAvailable: boolean;
    ytdlpVersion: string | null;
    ffmpegAvailable: boolean;
  };
  limits: {
    telegramMaxUploadMb: number;
    maxPlaylistItems: number;
    cacheTtlMinutes: number;
    pageSizeTelegram: number;
    pageSizeWeb: number;
  };
  stats: {
    cachedVideos: number;
    cachedPlaylists: number;
    activeDownloads: number;
    maxConcurrentDownloads: number;
  };
}

export interface HistoryEntry {
  query: string;
  title: string;
  host: string;
  kind: 'single' | 'playlist' | 'webpage' | 'search';
  count?: number;
  checkedAt: number;
}

export type AuditSeverity = 'critical' | 'medium' | 'pass';

export interface AuditFinding {
  id: string;
  severity: AuditSeverity;
  category: string;
  location: string;
  title: string;
  problem: string;
  fix: string;
}

export interface RequirementRow {
  requirement: string;
  originalStatus: 'pass' | 'partial' | 'fail';
  originalNote: string;
  currentNote: string;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        ready: () => void;
        expand: () => void;
        close: () => void;
        colorScheme?: 'light' | 'dark';
        initData?: string;
        platform?: string;
      };
    };
  }
}
