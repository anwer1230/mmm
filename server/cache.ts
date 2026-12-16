import { generateId, signProxyToken } from './security.ts';
import type { PlaylistRecord, PublicVideoItem, VideoItem } from './types.ts';

export const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_VIDEOS = 1500;
const MAX_PLAYLISTS = 200;

class MediaCache {
  private readonly videos = new Map<string, VideoItem>();
  private readonly playlists = new Map<string, PlaylistRecord>();

  public saveVideo(input: Omit<VideoItem, 'id' | 'createdAt' | 'expiresAt'>): VideoItem {
    this.pruneExpired();
    const now = Date.now();
    const item: VideoItem = {
      ...input,
      id: generateId(9),
      createdAt: now,
      expiresAt: now + CACHE_TTL_MS,
    };
    this.videos.set(item.id, item);
    if (this.videos.size > MAX_VIDEOS) {
      const oldestKey = this.videos.keys().next().value;
      if (oldestKey) this.videos.delete(oldestKey);
    }
    return item;
  }

  public getVideo(id: string): VideoItem | null {
    const item = this.videos.get(id);
    if (!item) return null;
    if (item.expiresAt <= Date.now()) {
      this.videos.delete(id);
      return null;
    }
    // Slide expiration slightly on active interaction
    item.expiresAt = Date.now() + CACHE_TTL_MS;
    return item;
  }

  public updateVideo(id: string, patch: Partial<VideoItem>): VideoItem | null {
    const existing = this.getVideo(id);
    if (!existing) return null;
    Object.assign(existing, patch, { expiresAt: Date.now() + CACHE_TTL_MS });
    return existing;
  }

  public savePlaylist(input: Omit<PlaylistRecord, 'id' | 'createdAt' | 'expiresAt'>): PlaylistRecord {
    this.pruneExpired();
    const now = Date.now();
    const record: PlaylistRecord = {
      ...input,
      id: generateId(9),
      createdAt: now,
      expiresAt: now + CACHE_TTL_MS,
    };
    this.playlists.set(record.id, record);
    if (this.playlists.size > MAX_PLAYLISTS) {
      const oldestKey = this.playlists.keys().next().value;
      if (oldestKey) this.playlists.delete(oldestKey);
    }
    return record;
  }

  public getPlaylist(id: string): PlaylistRecord | null {
    const record = this.playlists.get(id);
    if (!record) return null;
    if (record.expiresAt <= Date.now()) {
      this.playlists.delete(id);
      return null;
    }
    record.expiresAt = Date.now() + CACHE_TTL_MS;
    return record;
  }

  public getPlaylistItems(playlist: PlaylistRecord): VideoItem[] {
    const result: VideoItem[] = [];
    for (const itemId of playlist.itemIds) {
      const item = this.getVideo(itemId);
      if (item) result.push(item);
    }
    return result;
  }

  public pruneExpired(): void {
    const now = Date.now();
    for (const [id, item] of this.videos.entries()) {
      if (item.expiresAt <= now) this.videos.delete(id);
    }
    for (const [id, pl] of this.playlists.entries()) {
      if (pl.expiresAt <= now) this.playlists.delete(id);
    }
  }

  public stats(): { cachedVideos: number; cachedPlaylists: number } {
    this.pruneExpired();
    return {
      cachedVideos: this.videos.size,
      cachedPlaylists: this.playlists.size,
    };
  }
}

export const mediaCache = new MediaCache();

export function toPublicVideoItem(item: VideoItem, includeStream = false): PublicVideoItem {
  const params = new URLSearchParams({ id: item.id });
  if (item.playlistId) params.set('list', item.playlistId);

  const streamToken = item.isVideo ? signProxyToken(`item:${item.id}`, '', CACHE_TTL_MS, 'media') : '';
  const thumbToken = item.thumbnail
    ? signProxyToken(item.thumbnail, item.referer || item.url, CACHE_TTL_MS, 'thumb')
    : '';

  return {
    id: item.id,
    title: item.title,
    url: item.url,
    streamUrl: includeStream ? item.streamUrl : undefined,
    proxyStreamUrl: item.isVideo
      ? `/api/stream/${encodeURIComponent(item.id)}?t=${encodeURIComponent(streamToken)}`
      : undefined,
    proxyThumbnailUrl: item.thumbnail
      ? `/api/thumb-proxy?t=${encodeURIComponent(thumbToken)}`
      : undefined,
    thumbnail: item.thumbnail,
    durationSec: item.durationSec,
    uploader: item.uploader,
    publisher: item.publisher,
    host: item.host,
    isVideo: item.isVideo,
    translated: Boolean(item.translated),
    mediaKind: item.mediaKind,
    embedUrl: item.embedUrl,
    embedBlocked: item.embedBlocked,
    method: item.method,
    playlistId: item.playlistId,
    playlistIndex: item.playlistIndex,
    watchPath: `/watch?${params.toString()}`,
  };
}
