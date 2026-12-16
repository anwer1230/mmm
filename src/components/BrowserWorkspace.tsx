import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Globe,
  Loader2,
  Play,
  Search,
  Trash2,
} from 'lucide-react';
import type { ExtractResponse, HistoryEntry, PublicVideoItem } from '../types';
import { resolveThumbnailSrc } from '../utils/apiClient';
import {
  formatDuration,
  formatRelativeTime,
  isSafeHttpUrl,
  mediaKindLabel,
  methodLabel,
} from '../utils/format';
import { DownloadQualityPicker } from './DownloadQualityPicker';
import { MediaPlayer } from './MediaPlayer';
import { VideoThumbnail } from './VideoThumbnail';

const HISTORY_KEY = 'anwer_media_history_v2';
const PREF_TRANS_KEY = 'anwer_media_prefer_translated_v1';
const PAGE_SIZE = 12;

type ResultTypeFilter = 'all' | 'translated' | 'video' | 'webpage';

const SAMPLE_QUERIES = [
  { label: 'فلم انسبشن مترجمم', value: 'فلم انسبشن مترجمم' },
  { label: 'site:vimeo.com nature', value: 'site:vimeo.com nature' },
  {
    label: 'فيديو MP4 مباشر',
    value: 'https://www.w3schools.com/html/mov_bbb.mp4',
  },
  {
    label: 'صفحة تحتوي على فيديوهات',
    value: 'https://www.w3schools.com/html/html5_video.asp',
  },
];

function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is HistoryEntry => {
        if (!entry || typeof entry !== 'object') return false;
        const e = entry as Record<string, unknown>;
        return typeof e.query === 'string' && e.query.trim().length > 0 && typeof e.title === 'string';
      })
      .slice(0, 12);
  } catch {
    return [];
  }
}

function loadPreferTranslated(): boolean {
  try {
    const raw = localStorage.getItem(PREF_TRANS_KEY);
    if (raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

interface SavedListState {
  result: ExtractResponse;
  page: number;
  query: string;
  typeFilter: ResultTypeFilter;
}

interface BrowserWorkspaceProps {
  privacyMode: boolean;
  allowDirectFallback: boolean;
  proxyConfigured: boolean;
  onTogglePrivacyMode: () => void;
}

export function BrowserWorkspace({
  privacyMode,
  allowDirectFallback,
  proxyConfigured,
  onTogglePrivacyMode,
}: BrowserWorkspaceProps) {
  const [inputText, setInputText] = useState('');
  const [preferTranslated, setPreferTranslated] = useState<boolean>(() => loadPreferTranslated());
  const [loading, setLoading] = useState(false);
  const [loadingLabel, setLoadingLabel] = useState('جاري البحث وفحص الرابط…');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractResponse | null>(null);
  const [previousSearch, setPreviousSearch] = useState<SavedListState | null>(null);

  // Selected item & user action ("choice" shows Watch or Download first, matching bot flow)
  const [selectedItem, setSelectedItem] = useState<PublicVideoItem | null>(null);
  const [activeAction, setActiveAction] = useState<'choice' | 'watch' | 'download'>('choice');

  // Playlist / search browsing state
  const [listFilterQuery, setListFilterQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<ResultTypeFilter>('all');
  const [playlistPage, setPlaylistPage] = useState(0);

  // Copy feedback
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Recent checks stored locally
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadHistory());

  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 12)));
    } catch {
      // Ignore storage quota errors
    }
  }, [history]);

  useEffect(() => {
    try {
      localStorage.setItem(PREF_TRANS_KEY, String(preferTranslated));
    } catch {
      // Ignore storage quota errors
    }
  }, [preferTranslated]);

  const recordHistory = (rawInput: string, res: ExtractResponse) => {
    const title =
      res.kind === 'search' && res.playlist?.searchMeta
        ? res.playlist.searchMeta.siteDomain
          ? `${res.playlist.searchMeta.fixedQuery} · ${res.playlist.searchMeta.siteDomain}`
          : res.playlist.searchMeta.fixedQuery
        : (res.kind === 'playlist' && res.playlist?.title) || res.item?.title || res.host;

    const entry: HistoryEntry = {
      query: rawInput.trim(),
      title,
      host: res.host,
      kind: res.kind,
      count: res.playlist?.totalCount,
      checkedAt: Date.now(),
    };
    setHistory((prev) => [entry, ...prev.filter((h) => h.query !== entry.query)].slice(0, 12));
  };

  const runSmartResolve = async (
    raw: string,
    options: { preferTrans?: boolean; keepPrevious?: boolean } = {}
  ) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setError('يرجى كتابة اسم مقطع أو فيلم، أو إدخال رابط أو عنوان موقع مثل vimeo.com.');
      return;
    }

    const usePreferTrans = options.preferTrans ?? preferTranslated;
    setInputText(trimmed);
    setLoading(true);
    setLoadingLabel(
      /^https?:\/\//i.test(trimmed) || (!trimmed.includes(' ') && trimmed.includes('.'))
        ? 'جاري فتح الموقع واستخراج المحتوى…'
        : 'جاري تنقية الاسم والبحث في كل المواقع…'
    );
    setError(null);
    if (!options.keepPrevious) setPreviousSearch(null);
    setSelectedItem(null);
    setActiveAction('choice');
    setListFilterQuery('');
    setTypeFilter('all');
    setPlaylistPage(0);

    try {
      const response = await fetch('/api/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: trimmed, preferTranslated: usePreferTrans }),
      });
      const data = (await response.json().catch(() => null)) as (ExtractResponse & { error?: string }) | null;
      if (!response.ok || !data || data.error) {
        throw new Error(data?.error || 'تعذر تنفيذ البحث أو فحص الرابط.');
      }

      setResult(data);
      recordHistory(trimmed, data);

      if ((data.kind === 'single' || data.kind === 'webpage') && data.item) {
        setSelectedItem(data.item);
        setActiveAction('choice');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'حدث خطأ أثناء الاتصال بالخادم.');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runSmartResolve(inputText);
  };

  const togglePreferTranslated = () => {
    const next = !preferTranslated;
    setPreferTranslated(next);
    // Re-sort active search results immediately
    if (result?.kind === 'search' && result.playlist) {
      const sorted = [...result.playlist.items].sort((a, b) => {
        if (next && a.translated !== b.translated) return a.translated ? -1 : 1;
        if (a.isVideo !== b.isVideo) return a.isVideo ? -1 : 1;
        return (a.playlistIndex ?? 0) - (b.playlistIndex ?? 0);
      });
      setResult({
        ...result,
        playlist: {
          ...result.playlist,
          searchMeta: result.playlist.searchMeta
            ? { ...result.playlist.searchMeta, preferTranslated: next }
            : undefined,
          items: sorted,
        },
      });
      setPlaylistPage(0);
    }
  };

  const allListItems = result?.playlist?.items ?? [];

  const typeCounts = useMemo(() => {
    let translated = 0;
    let video = 0;
    let webpage = 0;
    for (const item of allListItems) {
      if (item.translated) translated += 1;
      if (item.isVideo) video += 1;
      else webpage += 1;
    }
    return { all: allListItems.length, translated, video, webpage };
  }, [allListItems]);

  const filteredListItems = useMemo(() => {
    const q = listFilterQuery.trim().toLowerCase();
    return allListItems.filter((item) => {
      if (typeFilter === 'translated' && !item.translated) return false;
      if (typeFilter === 'video' && !item.isVideo) return false;
      if (typeFilter === 'webpage' && item.isVideo) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.host.toLowerCase().includes(q) ||
        (item.publisher ?? '').toLowerCase().includes(q) ||
        (item.uploader ?? '').toLowerCase().includes(q)
      );
    });
  }, [allListItems, listFilterQuery, typeFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredListItems.length / PAGE_SIZE));
  const safePage = Math.min(playlistPage, totalPages - 1);
  const pagedItems = filteredListItems.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const openListItem = (item: PublicVideoItem) => {
    // Clicking a webpage result inside search or a scraped website automatically opens & extracts its videos
    if (!item.isVideo && (result?.kind === 'search' || result?.kind === 'playlist')) {
      setPreviousSearch({
        result,
        page: safePage,
        query: listFilterQuery,
        typeFilter,
      });
      void runSmartResolve(item.url, { keepPrevious: true });
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    setSelectedItem(item);
    setActiveAction('choice');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openFullSite = (siteItem: PublicVideoItem) => {
    setSelectedItem(siteItem);
    setActiveAction('watch');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const backToList = () => {
    setSelectedItem(null);
    setActiveAction('choice');
  };

  const backToPreviousSearch = () => {
    if (!previousSearch) return;
    setResult(previousSearch.result);
    setPlaylistPage(previousSearch.page);
    setListFilterQuery(previousSearch.query);
    setTypeFilter(previousSearch.typeFilter);
    setSelectedItem(null);
    setActiveAction('choice');
    setPreviousSearch(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const activeSiteItem = result?.siteItem ?? result?.playlist?.siteItem;
  const searchMeta = result?.playlist?.searchMeta;
  const miniAppFullUrl = selectedItem
    ? `${window.location.origin}${selectedItem.watchPath}`
    : result?.playlist
      ? `${window.location.origin}${result.playlist.watchPath}`
      : '';

  const isListView =
    !loading && (result?.kind === 'playlist' || result?.kind === 'search') && result.playlist && !selectedItem;

  return (
    <div className="space-y-10">
      {/* Focal smart search & URL extraction section */}
      <section className="border-b border-slate-200 pb-8">
        <div className="max-w-3xl">
          <h1 className="text-2xl font-bold tracking-tight text-slate-950 text-balance sm:text-3xl">
            متصفح ومحمل الفيديو الشامل
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-600 sm:text-base">
            اكتب اسم أي مقطع أو فيلم للبحث الذكي في كل المواقع مع تصحيح الاسم وتفضيل النسخ المترجمة، أو ابحث داخل موقع محدد (بصيغة <bdi dir="ltr" className="font-mono text-xs text-slate-800">site:domain</bdi> ثم الكلمة، أو الكلمة <span aria-hidden="true">|</span> <bdi dir="ltr" className="font-mono text-xs text-slate-800">domain</bdi>)، أو أدخل عنوان موقع أو رابطاً مباشراً لفتحه واستخراج فيديوهاته.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="mt-6 flex flex-col gap-3 sm:flex-row">
          <label htmlFor="smart-input" className="sr-only">
            اكتب اسم المقطع أو رابط أو عنوان موقع
          </label>
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 right-3.5 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              id="smart-input"
              type="text"
              dir={inputText ? 'auto' : 'rtl'}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder="ابحث باسم فيلم أو مقطع، أو أدخل رابطاً أو عنوان موقع…"
              className="h-12 w-full rounded-lg border border-slate-300 bg-white pr-10 pl-4 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-600 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-lg bg-sky-700 px-6 text-sm font-semibold text-white whitespace-nowrap transition-colors duration-150 hover:bg-sky-800 disabled:opacity-70"
          >
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                جاري التنفيذ…
              </>
            ) : (
              'بحث / فحص'
            )}
          </button>
        </form>

        <div className="mt-3.5 flex flex-col justify-between gap-3 text-xs text-slate-600 md:flex-row md:items-center">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 sm:gap-x-2">
            <span>جرّب:</span>
            {SAMPLE_QUERIES.map((sample, idx) => (
              <span key={sample.value} className="inline-flex items-center gap-2">
                {idx > 0 && <span aria-hidden="true" className="hidden text-slate-300 sm:inline">·</span>}
                <button
                  type="button"
                  onClick={() => void runSmartResolve(sample.value)}
                  className="font-medium text-sky-700 underline-offset-4 hover:underline whitespace-nowrap"
                >
                  {sample.label}
                </button>
              </span>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 shrink-0">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-800 select-none">
              <input
                type="checkbox"
                checked={preferTranslated}
                onChange={togglePreferTranslated}
                className="h-4 w-4 rounded border-slate-300 accent-sky-700"
              />
              <span className="whitespace-nowrap">أولوية النسخ المترجمة</span>
            </label>
            <label
              className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-800 select-none"
              title="يمرر البحث والصور وبث الفيديو عبر وسيط الخادم لإخفاء عنوان IP جهازك"
            >
              <input
                type="checkbox"
                checked={privacyMode}
                onChange={onTogglePrivacyMode}
                className="h-4 w-4 rounded border-slate-300 accent-sky-700"
              />
              <span className="whitespace-nowrap">إخفاء IP عبر الوسيط</span>
            </label>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
      </section>

      {/* Loading skeleton */}
      {loading && (
        <section aria-busy="true" className="space-y-4">
          <p className="text-sm text-slate-600">{loadingLabel}</p>
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
            <div className="space-y-4 lg:col-span-8">
              <div className="aspect-video w-full animate-pulse rounded-lg bg-slate-200" />
              <div className="h-6 w-2/3 animate-pulse rounded bg-slate-200" />
              <div className="h-12 w-full animate-pulse rounded-lg bg-slate-200" />
            </div>
            <div className="space-y-3 lg:col-span-4">
              <div className="h-5 w-1/2 animate-pulse rounded bg-slate-200" />
              <div className="h-10 w-full animate-pulse rounded bg-slate-200" />
              <div className="h-10 w-full animate-pulse rounded bg-slate-200" />
              <div className="h-10 w-full animate-pulse rounded bg-slate-200" />
            </div>
          </div>
        </section>
      )}

      {/* Active Result — Single Video, Webpage, or Selected Item */}
      {!loading && selectedItem && (
        <section className="space-y-5">
          <div className="flex flex-wrap items-center gap-4">
            {(result?.kind === 'playlist' || result?.kind === 'search') && result.playlist && (
              <button
                type="button"
                onClick={backToList}
                className="inline-flex min-h-[40px] items-center gap-2 text-sm font-medium text-sky-700 underline-offset-4 hover:underline whitespace-nowrap"
              >
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
                {result.kind === 'search' ? 'العودة إلى نتائج البحث' : 'العودة إلى القائمة'} ({result.playlist.totalCount} · صفحة {safePage + 1} من {totalPages})
              </button>
            )}
            {previousSearch && result?.kind !== 'playlist' && result?.kind !== 'search' && (
              <button
                type="button"
                onClick={backToPreviousSearch}
                className="inline-flex min-h-[40px] items-center gap-2 text-sm font-medium text-sky-700 underline-offset-4 hover:underline whitespace-nowrap"
              >
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
                العودة إلى نتائج البحث
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-12">
            {/* Primary visual / player stage */}
            <div className="space-y-5 lg:col-span-8">
              {activeAction === 'watch' ? (
                <MediaPlayer
                  item={selectedItem}
                  autoPlay
                  privacyMode={privacyMode}
                  allowDirectFallback={allowDirectFallback}
                />
              ) : (
                <div className="relative overflow-hidden rounded-lg">
                  <VideoThumbnail
                    src={resolveThumbnailSrc(selectedItem, privacyMode)}
                    alt={selectedItem.title}
                    host={selectedItem.host}
                    durationSec={selectedItem.durationSec}
                    isVideo={selectedItem.isVideo}
                    showPlayHint={selectedItem.isVideo}
                    className="aspect-video w-full"
                  />
                  <button
                    type="button"
                    onClick={() => setActiveAction('watch')}
                    aria-label={selectedItem.isVideo ? 'تشغيل الفيديو الآن' : 'فتح الصفحة في المتصفح'}
                    className="absolute inset-0 bg-transparent transition-colors hover:bg-black/15"
                  />
                </div>
              )}

              <div>
                <h2 className="text-xl font-bold text-slate-950 break-words">
                  {selectedItem.title}
                </h2>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
                  {selectedItem.translated && (
                    <>
                      <span className="font-semibold text-emerald-700">مترجم</span>
                      <span aria-hidden="true">·</span>
                    </>
                  )}
                  <span className="font-mono" dir="ltr">
                    {selectedItem.publisher || selectedItem.host}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{mediaKindLabel(selectedItem.mediaKind)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{methodLabel(selectedItem.method)}</span>
                  {selectedItem.durationSec ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums" dir="ltr">
                        {formatDuration(selectedItem.durationSec)}
                      </span>
                    </>
                  ) : null}
                </div>
              </div>

              {result?.warning && !selectedItem.isVideo && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                  {result.warning}
                </div>
              )}

              {/* The 2 primary actions: Watch or Download */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setActiveAction('watch')}
                  className={`inline-flex min-h-[48px] items-center justify-center gap-2 rounded-lg px-5 py-3 text-sm font-semibold whitespace-nowrap transition-colors duration-150 ${
                    activeAction === 'watch'
                      ? 'bg-slate-900 text-white'
                      : 'bg-sky-700 text-white hover:bg-sky-800'
                  }`}
                >
                  {selectedItem.isVideo ? (
                    <>
                      <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                      {activeAction === 'watch' ? 'جاري البث المباشر' : 'مشاهدة (بث مباشر)'}
                    </>
                  ) : (
                    <>
                      <Globe className="h-4 w-4" aria-hidden="true" />
                      {activeAction === 'watch' ? 'مفتوح في المتصفح' : 'فتح وتصفح الموقع بالكامل'}
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() =>
                    setActiveAction((prev) => (prev === 'download' ? 'choice' : 'download'))
                  }
                  className={`inline-flex min-h-[48px] items-center justify-center gap-2 rounded-lg border px-5 py-3 text-sm font-semibold whitespace-nowrap transition-colors duration-150 ${
                    activeAction === 'download'
                      ? 'border-sky-700 bg-sky-50 text-sky-900'
                      : 'border-slate-300 bg-white text-slate-900 hover:border-slate-400 hover:bg-slate-50'
                  }`}
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  {selectedItem.isVideo ? 'تحميل' : 'محاولة تحميل كفيديو'}
                </button>
              </div>

              {activeAction === 'download' && (
                <DownloadQualityPicker
                  itemId={selectedItem.id}
                  title={selectedItem.title}
                  onCancel={() => setActiveAction('choice')}
                />
              )}
            </div>

            {/* Clean unboxed hairline metadata column */}
            <aside className="border-t border-slate-200 pt-5 lg:col-span-4 lg:border-t-0 lg:border-r lg:border-slate-200 lg:pt-0 lg:pr-6">
              <h3 className="text-sm font-semibold text-slate-900">تفاصيل العنصر</h3>
              <dl className="mt-3 divide-y divide-slate-200 text-sm">
                <div className="flex items-center justify-between gap-4 py-2.5">
                  <dt className="text-slate-500">النوع</dt>
                  <dd className="font-medium text-slate-900">{mediaKindLabel(selectedItem.mediaKind)}</dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2.5">
                  <dt className="text-slate-500">مؤشر الترجمة</dt>
                  <dd className={`font-medium ${selectedItem.translated ? 'text-emerald-700' : 'text-slate-700'}`}>
                    {selectedItem.translated ? 'تظهر مؤشرات ترجمة' : 'غير محدد'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2.5">
                  <dt className="text-slate-500">المصدر</dt>
                  <dd className="truncate font-mono text-xs text-slate-800" dir="ltr">
                    {selectedItem.host}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2.5">
                  <dt className="text-slate-500">جودات التحميل</dt>
                  <dd className="font-medium text-slate-900">متوسطة / عالية فقط</dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2.5">
                  <dt className="text-slate-500">مسار البث</dt>
                  <dd className={`font-medium ${privacyMode ? 'text-emerald-700' : 'text-slate-700'}`}>
                    {privacyMode
                      ? proxyConfigured
                        ? 'عبر وسيط الخادم وبروكسي'
                        : 'عبر وسيط الخادم'
                      : 'مباشر'}
                  </dd>
                </div>
              </dl>

              <div className="mt-5 space-y-2.5 border-t border-slate-200 pt-4">
                {activeSiteItem && activeSiteItem.id !== selectedItem.id && result?.kind === 'single' && (
                  <button
                    type="button"
                    onClick={() => openFullSite(activeSiteItem)}
                    className="flex min-h-[42px] w-full items-center justify-between gap-2 rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-900 transition-colors hover:bg-slate-50"
                  >
                    <span className="whitespace-nowrap">فتح وتصفح الموقع بالكامل</span>
                    <Globe className="h-3.5 w-3.5 shrink-0 text-sky-700" aria-hidden="true" />
                  </button>
                )}

                <a
                  href={selectedItem.watchPath}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex min-h-[42px] w-full items-center justify-between gap-2 rounded-md border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 transition-colors hover:bg-slate-50"
                >
                  <span className="whitespace-nowrap">فتح في وضع مشغل تيليجرام</span>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                </a>

                {miniAppFullUrl && (
                  <button
                    type="button"
                    onClick={() => void copyText('watch-url', miniAppFullUrl)}
                    className="flex min-h-[42px] w-full items-center justify-between gap-2 rounded-md border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 transition-colors hover:bg-slate-50"
                  >
                    <span className="whitespace-nowrap">
                      {copiedKey === 'watch-url' ? 'تم نسخ رابط المشغل' : 'نسخ رابط المشاهدة المباشرة'}
                    </span>
                    {copiedKey === 'watch-url' ? (
                      <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                    )}
                  </button>
                )}

                {isSafeHttpUrl(selectedItem.url) && (
                  <a
                    href={selectedItem.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex min-h-[42px] w-full items-center justify-between gap-2 rounded-md px-3.5 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
                  >
                    <span className="whitespace-nowrap">
                      {privacyMode ? 'فتح الرابط الأصلي (خارج الوسيط)' : 'فتح الرابط الأصلي في نافذة جديدة'}
                    </span>
                    <ExternalLink className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                  </a>
                )}
              </div>
            </aside>
          </div>
        </section>
      )}

      {/* Active Result — Search Results OR Multi-video Website Playlist */}
      {isListView && result?.playlist && (
        <section className="space-y-5">
          {previousSearch && result.kind !== 'search' && (
            <div>
              <button
                type="button"
                onClick={backToPreviousSearch}
                className="inline-flex min-h-[40px] items-center gap-2 text-sm font-medium text-sky-700 underline-offset-4 hover:underline whitespace-nowrap"
              >
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
                العودة إلى نتائج البحث السابقة
              </button>
            </div>
          )}

          <div className="space-y-4 border-b border-slate-200 pb-4">
            <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-end">
              <div className="min-w-0">
                {searchMeta && (
                  <p className="mb-1 text-xs leading-relaxed text-slate-600 break-words">
                    الاسم بعد التنقية والإصلاح:{' '}
                    <bdi dir="auto" className="font-semibold text-slate-950">
                      {searchMeta.fixedQuery}
                    </bdi>
                    {searchMeta.originalQuery.trim() !== searchMeta.fixedQuery.trim() && (
                      <span className="mr-1.5 text-slate-500">
                        (الأصل: <bdi dir="auto">{searchMeta.originalQuery}</bdi>)
                      </span>
                    )}
                  </p>
                )}
                <h2 className="text-xl font-bold leading-snug text-slate-950 break-words">
                  {searchMeta ? (
                    <>
                      {searchMeta.siteDomain ? (
                        <>
                          نتائج «<bdi dir="auto">{searchMeta.fixedQuery}</bdi>» داخل{' '}
                          <bdi dir="ltr" className="font-mono text-lg">{searchMeta.siteDomain}</bdi>
                        </>
                      ) : (
                        <>
                          نتائج البحث: <bdi dir="auto">{searchMeta.fixedQuery}</bdi>
                        </>
                      )}
                    </>
                  ) : (
                    <bdi dir="auto">{result.playlist.title}</bdi>
                  )}
                </h2>
                <p className="mt-1 text-xs text-slate-600 tabular-nums">
                  تم العثور على <strong className="font-semibold text-slate-900">{result.playlist.totalCount}</strong>{' '}
                  {result.kind === 'search' ? 'نتيجة' : typeCounts.video === allListItems.length ? 'فيديو' : 'عنصر'}
                  <span aria-hidden="true" className="mx-1.5">·</span>
                  {methodLabel(result.method)}
                  {searchMeta?.preferTranslated && (
                    <>
                      <span aria-hidden="true" className="mx-1.5">·</span>
                      <span className="font-medium text-emerald-700">الأولوية للنسخ المترجمة</span>
                    </>
                  )}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                {activeSiteItem && (
                  <button
                    type="button"
                    onClick={() => openFullSite(activeSiteItem)}
                    className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-slate-800"
                  >
                    <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                    فتح وتصفح الموقع بالكامل
                  </button>
                )}
                <a
                  href={result.playlist.watchPath}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-medium text-slate-800 whitespace-nowrap hover:bg-slate-50"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  فتح كمشغل مصغر
                </a>
              </div>
            </div>

            {allListItems.length > 0 && (
              <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
                <div
                  role="tablist"
                  aria-label="تصفية النتائج حسب النوع"
                  className="inline-flex items-center gap-1 self-start rounded-lg bg-slate-200/70 p-1"
                >
                  {(
                    [
                      { id: 'all', label: 'الكل', count: typeCounts.all },
                      { id: 'translated', label: 'مترجم', count: typeCounts.translated },
                      { id: 'video', label: 'فيديو', count: typeCounts.video },
                      { id: 'webpage', label: 'مواقع', count: typeCounts.webpage },
                    ] as const
                  )
                    .filter((tab) => tab.id === 'all' || tab.count > 0)
                    .map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={typeFilter === tab.id}
                        onClick={() => {
                          setTypeFilter(tab.id);
                          setPlaylistPage(0);
                        }}
                        className={`min-h-[32px] rounded-md px-3 text-xs font-medium whitespace-nowrap tabular-nums transition-colors ${
                          typeFilter === tab.id
                            ? 'bg-white text-slate-950 shadow-xs'
                            : 'text-slate-600 hover:text-slate-950'
                        }`}
                      >
                        {tab.label} ({tab.count})
                      </button>
                    ))}
                </div>

                <div className="relative">
                  <Search
                    className="pointer-events-none absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={listFilterQuery}
                    onChange={(e) => {
                      setListFilterQuery(e.target.value);
                      setPlaylistPage(0);
                    }}
                    placeholder="تصفية داخل القائمة…"
                    className="h-10 w-full rounded-lg border border-slate-300 bg-white pr-9 pl-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-600 focus:outline-none sm:w-56"
                  />
                </div>
              </div>
            )}
          </div>

          {(result.warning || result.playlist.warning) && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-950 sm:text-sm"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
              <span>{result.warning || result.playlist.warning}</span>
            </div>
          )}

          {pagedItems.length === 0 ? (
            <div className="py-12 text-center text-sm text-slate-600">
              {allListItems.length === 0 ? (
                <span>
                  لم يتم العثور على نتائج مطابقة. جرّب صيغة بحث أخرى أو افتح الموقع مباشرة.
                </span>
              ) : (
                <span>
                  لا توجد عناصر تطابق التصفية الحالية.{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setListFilterQuery('');
                      setTypeFilter('all');
                      setPlaylistPage(0);
                    }}
                    className="font-medium text-sky-700 underline-offset-4 hover:underline"
                  >
                    عرض الكل
                  </button>
                </span>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-x-5 gap-y-6 sm:grid-cols-2 lg:grid-cols-3">
              {pagedItems.map((item, idx) => {
                const displayNumber = safePage * PAGE_SIZE + idx + 1;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => openListItem(item)}
                    className="group flex flex-col text-right transition-colors"
                  >
                    <div className="w-full overflow-hidden rounded-lg border border-slate-200">
                      <VideoThumbnail
                        src={resolveThumbnailSrc(item, privacyMode)}
                        alt={item.title}
                        host={item.host}
                        durationSec={item.durationSec}
                        isVideo={item.isVideo}
                        showPlayHint={item.isVideo}
                        className="aspect-video w-full transition-transform duration-200 group-hover:scale-[1.02]"
                      />
                    </div>
                    <div className="mt-2.5 flex items-start gap-2">
                      <span className="mt-0.5 font-mono text-xs text-slate-400 tabular-nums">
                        {String(displayNumber).padStart(2, '0')}
                      </span>
                      <div className="min-w-0 flex-1">
                        <h3 className="line-clamp-2 text-sm font-semibold text-slate-900 group-hover:text-sky-700">
                          {item.title}
                        </h3>
                        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500">
                          {item.translated && (
                            <>
                              <span className="font-semibold text-emerald-700">مترجم</span>
                              <span aria-hidden="true">·</span>
                            </>
                          )}
                          <span>{item.isVideo ? 'فيديو' : 'موقع'}</span>
                          <span aria-hidden="true">·</span>
                          <span className="truncate font-mono" dir="ltr">
                            {item.publisher || item.host}
                          </span>
                        </p>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Pagination */}
          {totalPages > 1 && (
            <nav
              aria-label="التنقل بين صفحات القائمة"
              className="flex items-center justify-between border-t border-slate-200 pt-4"
            >
              <button
                type="button"
                disabled={safePage === 0}
                onClick={() => {
                  setPlaylistPage((p) => Math.max(0, p - 1));
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-800 whitespace-nowrap hover:bg-slate-50 disabled:opacity-40"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
                السابق
              </button>

              <span className="text-sm text-slate-600 tabular-nums">
                صفحة <strong className="font-semibold text-slate-900">{safePage + 1}</strong> من {totalPages}
              </span>

              <button
                type="button"
                disabled={safePage >= totalPages - 1}
                onClick={() => {
                  setPlaylistPage((p) => Math.min(totalPages - 1, p + 1));
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-800 whitespace-nowrap hover:bg-slate-50 disabled:opacity-40"
              >
                التالي
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
            </nav>
          )}
        </section>
      )}

      {/* Clean empty state when no link/query has been run yet */}
      {!loading && !result && (
        <section
          className={`grid grid-cols-1 gap-8 md:grid-cols-3 ${
            history.length > 0 ? 'border-b border-slate-200 pb-10' : ''
          }`}
        >
          <div>
            <p className="font-mono text-xs text-slate-400">01</p>
            <h2 className="mt-1 text-base font-semibold text-slate-900">بحث شامل وتصحيح الأسماء</h2>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
              اكتب اسم أي فيلم أو مقطع (مثل «فلم انسبشن مترجمم»). ينقي النظام الاسم ويصححه تلقائياً ثم يبحث في كل مواقع الفيديو والويب مع وضع النسخ المترجمة في الأعلى.
            </p>
          </div>
          <div>
            <p className="font-mono text-xs text-slate-400">02</p>
            <h2 className="mt-1 text-base font-semibold text-slate-900">فتح أي موقع أو البحث بداخله</h2>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
              أدخل عنوان موقع مباشرة (مثل <bdi dir="ltr" className="font-mono text-xs text-slate-800">vimeo.com</bdi>) لفتحه واستخراج كل فيديوهاته، أو ابحث داخله بصيغة <bdi dir="ltr" className="font-mono text-xs text-slate-800">site:domain</bdi> متبوعة بالكلمة، أو الكلمة <span aria-hidden="true">|</span> <bdi dir="ltr" className="font-mono text-xs text-slate-800">domain</bdi>، أو رابط متبوع بكلمة.
            </p>
          </div>
          <div>
            <p className="font-mono text-xs text-slate-400">03</p>
            <h2 className="mt-1 text-base font-semibold text-slate-900">مشاهدة أو تحميل بجودتين فقط</h2>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
              اضغط على أي نتيجة لفتحها أو عرض خياري المشاهدة المباشرة (MP4 وHLS) والتحميل المحصور في جودة متوسطة (حتى 480p) أو عالية (حتى 1080p) فقط.
            </p>
          </div>
        </section>
      )}

      {/* Session history */}
      {history.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-sm font-semibold text-slate-900">عمليات البحث والروابط الأخيرة</h2>
            <button
              type="button"
              onClick={() => setHistory([])}
              className="inline-flex min-h-[36px] items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900 whitespace-nowrap"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              مسح السجل
            </button>
          </div>

          <div className="overflow-x-auto border-t border-slate-200">
            <table className="w-full text-right text-sm">
              <tbody className="divide-y divide-slate-200">
                {history.map((entry) => (
                  <tr key={entry.query} className="hover:bg-slate-100/70">
                    <td className="py-2.5 pl-4">
                      <button
                        type="button"
                        onClick={() => void runSmartResolve(entry.query)}
                        className="max-w-md truncate text-right font-medium text-slate-900 hover:text-sky-700"
                      >
                        <bdi dir="auto">{entry.title}</bdi>
                      </button>
                    </td>
                    <td className="hidden py-2.5 pl-4 text-xs text-slate-500 sm:table-cell whitespace-nowrap">
                      {entry.kind === 'search'
                        ? `بحث · ${entry.count ?? 0} نتيجة`
                        : entry.kind === 'playlist'
                          ? `قائمة · ${entry.count ?? 0} فيديو`
                          : entry.kind === 'single'
                            ? 'فيديو'
                            : 'صفحة ويب'}
                    </td>
                    <td className="hidden py-2.5 pl-4 font-mono text-xs text-slate-500 md:table-cell" dir="ltr">
                      {entry.host}
                    </td>
                    <td className="py-2.5 text-left text-xs text-slate-500 whitespace-nowrap tabular-nums">
                      {formatRelativeTime(entry.checkedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
