export type Quality = 'medium' | 'high';

export type ExtractionMethod =
  | 'ytdlp'
  | 'html-scrape'
  | 'direct-media'
  | 'webpage-fallback'
  | 'search-all'
  | 'search-site';

export type MediaKind = 'mp4' | 'hls' | 'dash' | 'video' | 'webpage' | 'embed';

export interface VideoItem {
  id: string;
  title: string;
  url: string;
  streamUrl?: string;
  referer?: string;
  thumbnail?: string;
  durationSec?: number;
  uploader?: string;
  publisher?: string;
  host: string;
  isVideo: boolean;
  translated?: boolean;
  mediaKind: MediaKind;
  embedUrl?: string;
  embedBlocked?: boolean;
  method: ExtractionMethod;
  playlistId?: string;
  playlistIndex?: number;
  streamResolvedAt?: number;
  createdAt: number;
  expiresAt: number;
}

export interface SearchMeta {
  originalQuery: string;
  fixedQuery: string;
  siteDomain?: string;
  preferTranslated: boolean;
}

export interface PlaylistRecord {
  id: string;
  title: string;
  sourceUrl: string;
  host: string;
  method: ExtractionMethod;
  itemIds: string[];
  totalCount: number;
  siteItemId?: string;
  searchMeta?: SearchMeta;
  warning?: string;
  createdAt: number;
  expiresAt: number;
}

export interface PublicVideoItem {
  id: string;
  title: string;
  url: string;
  streamUrl?: string;
  proxyStreamUrl?: string;
  proxyThumbnailUrl?: string;
  thumbnail?: string;
  durationSec?: number;
  uploader?: string;
  publisher?: string;
  host: string;
  isVideo: boolean;
  translated: boolean;
  mediaKind: MediaKind;
  embedUrl?: string;
  embedBlocked?: boolean;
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
  warning?: string;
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
    ocrConfigured: boolean;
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
  privacy: {
    privacyModeDefault: boolean;
    allowDirectFallback: boolean;
    proxyStrict: boolean;
    envFileLoaded: boolean;
    proxyConfigured: boolean;
    proxyCount: number;
    proxyProtocols: string[];
    activeProxyLabel: string | null;
    healthyProxyCount: number;
    ignoredProxyCount: number;
    proxyConfigWarning: string | null;
    lastFailureReason: string | null;
    lastFailureAt: number | null;
    lastProbe: {
      ok: boolean;
      checkedAt: number;
      latencyMs: number;
      viaProxy: boolean;
      label: string | null;
    } | null;
  };
}
