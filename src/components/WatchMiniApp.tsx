import { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Globe,
  Loader2,
  Play,
} from 'lucide-react';
import type { ExtractResponse, PublicVideoItem, SearchMeta } from '../types';
import { resolveThumbnailSrc } from '../utils/apiClient';
import { formatDuration, isSafeHttpUrl, mediaKindLabel } from '../utils/format';
import { DownloadQualityPicker } from './DownloadQualityPicker';
import { MediaPlayer } from './MediaPlayer';
import { VideoThumbnail } from './VideoThumbnail';

interface PlaylistPayload {
  id: string;
  title: string;
  sourceUrl: string;
  host: string;
  totalCount: number;
  siteItem?: PublicVideoItem;
  searchMeta?: SearchMeta;
  items: PublicVideoItem[];
}

const MINI_PAGE_SIZE = 10;

interface WatchMiniAppProps {
  privacyMode: boolean;
  allowDirectFallback: boolean;
}

export function WatchMiniApp({ privacyMode, allowDirectFallback }: WatchMiniAppProps) {
  const [params, setParams] = useState(() => new URLSearchParams(window.location.search));
  const itemId = params.get('id');
  const listId = params.get('list');
  const privacyParam = params.get('privacy');
  const effectivePrivacy =
    privacyParam === '0' ? false : privacyParam === '1' ? true : privacyMode;

  const [item, setItem] = useState<PublicVideoItem | null>(null);
  const [playlist, setPlaylist] = useState<PlaylistPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showDownload, setShowDownload] = useState(false);
  const [page, setPage] = useState(0);

  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    if (tg) {
      try {
        tg.ready();
        tg.expand();
      } catch {
        // Ignore outside Telegram environment
      }
    }
    const onPop = () => setParams(new URLSearchParams(window.location.search));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setShowDownload(false);

    const load = async () => {
      try {
        if (itemId) {
          const res = await fetch(`/api/item/${encodeURIComponent(itemId)}?resolve=1`);
          const data = (await res.json().catch(() => null)) as { item?: PublicVideoItem; error?: string } | null;
          if (!res.ok || !data?.item) {
            throw new Error(data?.error || 'انتهت صلاحية الجلسة، أعد إرسال الرابط للبوت.');
          }
          if (!cancelled) {
            setItem(data.item);
            setPlaylist(null);
          }
          return;
        }

        if (listId) {
          const res = await fetch(`/api/playlist/${encodeURIComponent(listId)}`);
          const data = (await res.json().catch(() => null)) as { playlist?: PlaylistPayload; error?: string } | null;
          if (!res.ok || !data?.playlist) {
            throw new Error(data?.error || 'انتهت صلاحية القائمة، أعد إرسال رابط الموقع للبوت.');
          }
          if (!cancelled) {
            setPlaylist(data.playlist);
            setItem(null);
            setPage(0);
          }
          return;
        }

        throw new Error('لم يتم تحديد فيديو أو قائمة للعرض.');
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'تعذر تحميل المحتوى.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [itemId, listId]);

  const navigateWatch = (nextParams: URLSearchParams) => {
    const qs = nextParams.toString();
    window.history.pushState({}, '', `/watch${qs ? `?${qs}` : ''}`);
    setParams(new URLSearchParams(qs));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openFromPlaylist = async (target: PublicVideoItem) => {
    if (!target.isVideo && playlist) {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch('/api/extract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: target.url }),
        });
        const data = (await res.json().catch(() => null)) as ExtractResponse | null;
        if (res.ok && data) {
          if (data.kind === 'playlist' && data.playlist) {
            navigateWatch(new URLSearchParams({ list: data.playlist.id }));
            return;
          }
          if (data.item) {
            const next = new URLSearchParams({ id: data.item.id });
            if (listId) next.set('list', listId);
            navigateWatch(next);
            return;
          }
        }
      } catch {
        // Fall back to direct opening below
      } finally {
        setLoading(false);
      }
    }
    const next = new URLSearchParams({ id: target.id });
    if (listId) next.set('list', listId);
    navigateWatch(next);
  };

  const returnToList = () => {
    if (!listId) return;
    navigateWatch(new URLSearchParams({ list: listId }));
  };

  const totalPages = playlist ? Math.max(1, Math.ceil(playlist.items.length / MINI_PAGE_SIZE)) : 1;
  const safePage = Math.min(page, totalPages - 1);
  const pageItems = playlist
    ? playlist.items.slice(safePage * MINI_PAGE_SIZE, (safePage + 1) * MINI_PAGE_SIZE)
    : [];

  return (
    <div className="min-h-screen bg-[#0B0F14] text-slate-100">
      {/* Compact single-row bar (52px, <= 15% mobile sticky height) */}
      <header className="sticky top-0 z-30 flex h-13 items-center justify-between gap-4 border-b border-slate-800/90 bg-[#0B0F14]/95 px-4 backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-2">
          {itemId && listId ? (
            <button
              type="button"
              onClick={returnToList}
              className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 text-xs font-medium text-sky-400 hover:text-sky-300 whitespace-nowrap"
            >
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
              القائمة
            </button>
          ) : (
            <a
              href="/"
              className="shrink-0 text-sm font-bold text-white whitespace-nowrap hover:text-sky-400"
            >
              أنور ميديا
            </a>
          )}
          <span className="truncate text-xs text-slate-400">
            {item?.title || playlist?.title || ''}
          </span>
        </div>

        <a
          href="/"
          className="shrink-0 text-xs font-medium text-slate-400 underline-offset-4 hover:text-white hover:underline whitespace-nowrap"
        >
          الرئيسية
        </a>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-5">
        {loading && (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 text-slate-300">
            <Loader2 className="h-7 w-7 animate-spin text-sky-400" aria-hidden="true" />
            <p className="text-sm">جاري تجهيز العرض…</p>
          </div>
        )}

        {!loading && error && (
          <div className="mx-auto mt-16 max-w-md rounded-lg border border-slate-800 bg-slate-900 p-6 text-center">
            <AlertCircle className="mx-auto h-7 w-7 text-amber-400" aria-hidden="true" />
            <p className="mt-3 text-sm text-slate-200">{error}</p>
            <a
              href="/"
              className="mt-5 inline-flex min-h-[44px] items-center justify-center rounded-lg bg-sky-600 px-5 text-sm font-semibold text-white hover:bg-sky-500 whitespace-nowrap"
            >
              فحص رابط جديد
            </a>
          </div>
        )}

        {!loading && item && (
          <div className="space-y-5">
            <MediaPlayer
              item={item}
              autoPlay
              dark
              privacyMode={effectivePrivacy}
              allowDirectFallback={allowDirectFallback}
            />

            <div className="border-t border-slate-800 pt-4">
              <h1 className="text-lg font-bold text-white break-words">{item.title}</h1>
              <p className="mt-1 text-xs text-slate-400">
                <span className="font-mono" dir="ltr">{item.host}</span>
                <span aria-hidden="true" className="mx-1.5">·</span>
                {mediaKindLabel(item.mediaKind)}
                {item.durationSec ? (
                  <>
                    <span aria-hidden="true" className="mx-1.5">·</span>
                    <span className="font-mono tabular-nums" dir="ltr">
                      {formatDuration(item.durationSec)}
                    </span>
                  </>
                ) : null}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setShowDownload((v) => !v)}
                className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-lg bg-sky-600 px-5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-sky-500"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                {showDownload ? 'إخفاء خيارات التحميل' : 'تحميل (متوسطة / عالية)'}
              </button>

              {isSafeHttpUrl(item.url) && (
                <a
                  href={item.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    const tgOpen = window.Telegram?.WebApp?.openLink;
                    if (typeof tgOpen === 'function') {
                      e.preventDefault();
                      try { tgOpen(item.url); } catch {}
                    }
                  }}
                  className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-5 text-sm font-medium text-slate-100 whitespace-nowrap transition-colors hover:bg-slate-800"
                >
                  <ExternalLink className="h-4 w-4" aria-hidden="true" />
                  {effectivePrivacy ? 'فتح خارجياً (خارج الوسيط)' : 'فتح في المتصفح الخارجي'}
                </a>
              )}
            </div>

            {showDownload && (
              <DownloadQualityPicker
                itemId={item.id}
                title={item.title}
                dark
                onCancel={() => setShowDownload(false)}
              />
            )}
          </div>
        )}

        {!loading && playlist && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
              <div className="min-w-0">
                <h1 className="text-lg font-bold text-white break-words">
                  <bdi dir="auto">{playlist.title}</bdi>
                </h1>
                <p className="mt-1 text-xs text-slate-400 tabular-nums">
                  {playlist.totalCount} {playlist.searchMeta ? 'نتيجة' : 'عنصر'} · صفحة {safePage + 1} من {totalPages}
                </p>
              </div>
              {playlist.siteItem && (
                <button
                  type="button"
                  onClick={() => {
                    const next = new URLSearchParams({ id: playlist.siteItem!.id });
                    if (listId) next.set('list', listId);
                    navigateWatch(next);
                  }}
                  className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-sky-500"
                >
                  <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                  تصفح الموقع بالكامل
                </button>
              )}
            </div>

            <div className="divide-y divide-slate-800/80">
              {pageItems.map((entry, idx) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => void openFromPlaylist(entry)}
                  className="flex min-h-[68px] w-full items-center gap-3 py-3 text-right transition-colors hover:bg-slate-900/70"
                >
                  <span className="w-6 shrink-0 font-mono text-xs text-slate-500 tabular-nums">
                    {safePage * MINI_PAGE_SIZE + idx + 1}
                  </span>
                  <div className="w-24 shrink-0 overflow-hidden rounded">
                    <VideoThumbnail
                      src={resolveThumbnailSrc(entry, effectivePrivacy)}
                      alt={entry.title}
                      host={entry.host}
                      durationSec={entry.durationSec}
                      isVideo={entry.isVideo}
                      className="aspect-video w-full"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 text-sm font-medium text-slate-100">{entry.title}</p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 truncate text-xs text-slate-500">
                      {entry.translated && (
                        <>
                          <span className="font-semibold text-emerald-400">مترجم</span>
                          <span aria-hidden="true">·</span>
                        </>
                      )}
                      <span>{entry.isVideo ? 'فيديو' : 'موقع'}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono" dir="ltr">
                        {entry.publisher || entry.host}
                      </span>
                    </p>
                  </div>
                  {entry.isVideo ? (
                    <Play className="h-4 w-4 shrink-0 text-sky-400" aria-hidden="true" />
                  ) : (
                    <Globe className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                  )}
                </button>
              ))}
            </div>

            {totalPages > 1 && (
              <div className="flex items-center justify-between border-t border-slate-800 pt-4">
                <button
                  type="button"
                  disabled={safePage === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-4 text-sm text-white disabled:opacity-40 whitespace-nowrap"
                >
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  السابق
                </button>
                <span className="text-xs text-slate-400 tabular-nums">
                  {safePage + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages - 1}
                  onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-4 text-sm text-white disabled:opacity-40 whitespace-nowrap"
                >
                  التالي
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
