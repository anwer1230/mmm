import { useEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import Hls from 'hls.js';
import { AlertCircle, ExternalLink, Globe, Loader2, RefreshCw, Shield, ShieldAlert } from 'lucide-react';
import type { PublicVideoItem } from '../types';
import { resolveThumbnailSrc } from '../utils/apiClient';
import { isSafeHttpUrl } from '../utils/format';

interface MediaPlayerProps {
  item: PublicVideoItem;
  autoPlay?: boolean;
  dark?: boolean;
  privacyMode?: boolean;
  allowDirectFallback?: boolean;
}

type StreamMode = 'direct' | 'proxy' | 'iframe';

function openInTelegramIfAvailable(e: MouseEvent<HTMLAnchorElement>, url: string): void {
  const tgOpen = window.Telegram?.WebApp?.openLink;
  if (typeof tgOpen === 'function') {
    e.preventDefault();
    try {
      tgOpen(url);
    } catch {
      // Fallback: let browser handle if Telegram rejects
    }
  }
}

function chooseInitialMode(target: PublicVideoItem, privacyMode: boolean): StreamMode {
  if (!target.isVideo) return 'iframe';
  if (
    target.mediaKind === 'embed' &&
    (!target.streamUrl || target.streamUrl === target.url || target.streamUrl === target.embedUrl)
  ) {
    return 'iframe';
  }
  if (
    privacyMode ||
    target.mediaKind === 'hls' ||
    /\.m3u8(\?|$)/i.test(target.streamUrl || '') ||
    /\.m3u8(\?|$)/i.test(target.url)
  ) {
    return 'proxy';
  }
  return 'direct';
}

export function MediaPlayer({
  item,
  autoPlay = true,
  dark = false,
  privacyMode = true,
  allowDirectFallback = false,
}: MediaPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const privacyRef = useRef(privacyMode);
  const triedDirectAfterProxyRef = useRef(false);
  const triedProxyAfterDirectRef = useRef(false);
  privacyRef.current = privacyMode;

  const [resolvedItem, setResolvedItem] = useState<PublicVideoItem>(item);
  const [resolving, setResolving] = useState<boolean>(item.isVideo && !item.streamUrl);
  const [streamMode, setStreamMode] = useState<StreamMode>(() => chooseInitialMode(item, privacyMode));
  const [error, setError] = useState<string | null>(null);
  const [proxyBlockedFallback, setProxyBlockedFallback] = useState(false);
  const [allowIframeOnce, setAllowIframeOnce] = useState(false);
  const [forceIframeDespiteBlock, setForceIframeDespiteBlock] = useState(false);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  // Sync and resolve stream URL lazily when item changes
  useEffect(() => {
    let cancelled = false;
    setResolvedItem(item);
    setError(null);
    setProxyBlockedFallback(false);
    setAllowIframeOnce(false);
    setForceIframeDespiteBlock(false);
    setIframeLoaded(false);
    setRetryNonce(0);
    triedDirectAfterProxyRef.current = false;
    triedProxyAfterDirectRef.current = false;

    const usePrivacy = privacyRef.current;

    if (!item.isVideo) {
      setStreamMode('iframe');
      setResolving(false);
      return;
    }

    if (item.streamUrl) {
      setStreamMode(chooseInitialMode(item, usePrivacy));
      setResolving(false);
      return;
    }

    setResolving(true);
    fetch(`/api/item/${encodeURIComponent(item.id)}?resolve=1`)
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as { item?: PublicVideoItem; error?: string } | null;
        if (!res.ok || !data?.item) {
          throw new Error(data?.error || 'تعذر تجهيز رابط البث المباشر.');
        }
        if (cancelled) return;
        const next = data.item;
        setResolvedItem(next);
        setStreamMode(chooseInitialMode(next, privacyRef.current));
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'تعذر تحميل رابط البث.');
        if (item.mediaKind === 'embed' || item.embedUrl) setStreamMode('iframe');
      })
      .finally(() => {
        if (!cancelled) setResolving(false);
      });

    return () => {
      cancelled = true;
    };
  }, [item]);

  // Immediately tighten routing only when privacyMode transitions from off -> on
  const prevPrivacyRef = useRef(privacyMode);
  useEffect(() => {
    const turnedOn = privacyMode && !prevPrivacyRef.current;
    prevPrivacyRef.current = privacyMode;
    if (turnedOn) {
      setAllowIframeOnce(false);
      setIframeLoaded(false);
      setError(null);
      setProxyBlockedFallback(false);
      setStreamMode((prev) => (prev === 'direct' && resolvedItem.isVideo ? 'proxy' : prev));
    }
  }, [privacyMode, resolvedItem.isVideo]);

  const handlePlaybackFailure = () => {
    if (streamMode === 'direct') {
      if (!triedProxyAfterDirectRef.current) {
        triedProxyAfterDirectRef.current = true;
        setStreamMode('proxy');
        return;
      }
      if (resolvedItem.embedUrl) {
        setStreamMode('iframe');
        return;
      }
      setError('تعذر تشغيل هذا الفيديو داخل المشغل. يمكنك فتح الرابط الأصلي في المتصفح الخارجي.');
      return;
    }

    if (streamMode === 'proxy') {
      // Never silently drop to direct device IP when privacy mode is on and direct fallback is disabled
      if (privacyMode && !allowDirectFallback) {
        setProxyBlockedFallback(true);
        setError(
          'تعذر تشغيل البث عبر وسيط الخادم لهذا المصدر. لم يتم التحويل إلى الاتصال المباشر تلقائياً حفاظاً على خصوصية عنوان IP لجهازك.'
        );
        return;
      }

      if (resolvedItem.mediaKind === 'embed' || resolvedItem.embedUrl) {
        setStreamMode('iframe');
        return;
      }

      if (!triedDirectAfterProxyRef.current && resolvedItem.streamUrl) {
        triedDirectAfterProxyRef.current = true;
        setStreamMode('direct');
        return;
      }

      setError('تعذر تشغيل البث داخل المشغل (قد يمنع المصدر التشغيل المباشر). يمكنك فتح الرابط الأصلي في المتصفح.');
    }
  };

  // Attach HLS.js or native <video> source
  useEffect(() => {
    if (resolving || streamMode === 'iframe') return;
    const video = videoRef.current;
    if (!video) return;

    const targetSrc =
      streamMode === 'proxy'
        ? resolvedItem.proxyStreamUrl || `/api/stream/${encodeURIComponent(resolvedItem.id)}`
        : resolvedItem.streamUrl || resolvedItem.url;

    if (!targetSrc) return;

    const looksLikeHls =
      resolvedItem.mediaKind === 'hls' ||
      /\.m3u8(\?|$)/i.test(resolvedItem.streamUrl || '') ||
      /\.m3u8(\?|$)/i.test(resolvedItem.url);

    let hls: Hls | null = null;
    setError(null);
    setProxyBlockedFallback(false);

    if (looksLikeHls && Hls.isSupported()) {
      hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 30,
      });
      hls.loadSource(targetSrc);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (autoPlay) void video.play().catch(() => undefined);
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) {
          hls?.destroy();
          hls = null;
          handlePlaybackFailure();
        }
      });
    } else {
      video.src = targetSrc;
      video.load();
      if (autoPlay) void video.play().catch(() => undefined);
    }

    return () => {
      if (hls) {
        hls.destroy();
      }
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolving, streamMode, resolvedItem, autoPlay, retryNonce, privacyMode, allowDirectFallback]);

  const safeExternalUrl = isSafeHttpUrl(resolvedItem.url) ? resolvedItem.url : undefined;
  const safeEmbedUrl =
    resolvedItem.embedUrl && isSafeHttpUrl(resolvedItem.embedUrl) ? resolvedItem.embedUrl : undefined;
  const iframeSrc = resolvedItem.isVideo ? safeEmbedUrl || safeExternalUrl : safeExternalUrl;
  const posterSrc = resolveThumbnailSrc(resolvedItem, privacyMode);
  const mutedText = dark ? 'text-slate-400' : 'text-slate-600';

  const isWebpageEmbedBlocked =
    streamMode === 'iframe' &&
    !resolvedItem.isVideo &&
    Boolean(resolvedItem.embedBlocked) &&
    !forceIframeDespiteBlock;

  const showIframeGate =
    streamMode === 'iframe' && !isWebpageEmbedBlocked && privacyMode && !allowIframeOnce;

  const canTryDirect =
    resolvedItem.isVideo &&
    Boolean(resolvedItem.streamUrl || safeEmbedUrl || safeExternalUrl);

  const stageSizeClass =
    !resolvedItem.isVideo && !showIframeGate && !isWebpageEmbedBlocked
      ? 'h-[66vh] min-h-[380px] max-h-[820px]'
      : 'aspect-video min-h-[260px]';

  const retryViaProxy = () => {
    setError(null);
    setProxyBlockedFallback(false);
    setStreamMode('proxy');
    setRetryNonce((n) => n + 1);
  };

  const switchToExplicitDirect = () => {
    setError(null);
    setProxyBlockedFallback(false);
    if (
      safeEmbedUrl ||
      (resolvedItem.mediaKind === 'embed' && (!resolvedItem.streamUrl || resolvedItem.streamUrl === resolvedItem.url))
    ) {
      setAllowIframeOnce(true);
      setStreamMode('iframe');
      return;
    }
    setStreamMode('direct');
  };

  return (
    <div className="space-y-3">
      <div className={`relative w-full overflow-hidden rounded-lg bg-[#0B0F14] ${stageSizeClass}`}>
        {resolving ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 text-slate-300">
            <Loader2 className="h-7 w-7 animate-spin text-sky-400" aria-hidden="true" />
            <p className="text-sm">جاري تجهيز رابط البث عبر الخادم…</p>
          </div>
        ) : isWebpageEmbedBlocked ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-slate-950 px-6 py-6 text-center text-slate-200">
            <Globe className="h-8 w-8 text-sky-400" aria-hidden="true" />
            <div className="max-w-md space-y-1.5">
              <p className="text-sm font-semibold text-white">
                هذا الموقع يمنع العرض داخل إطار مضمّن
              </p>
              <p className="text-xs leading-relaxed text-slate-300">
                يفرض موقع <bdi dir="ltr" className="font-mono text-slate-100">{resolvedItem.host}</bdi> قيداً أمنياً يمنع فتحه داخل نافذة فرعية (<bdi dir="ltr" className="font-mono">X-Frame-Options</bdi>). افتحه مباشرة في المتصفح ليعمل بكامل صفحاته ومشغّلاته.
              </p>
            </div>
            {safeExternalUrl && (
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
                <a
                  href={safeExternalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => openInTelegramIfAvailable(e, safeExternalUrl)}
                  className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-lg bg-sky-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-sky-500 whitespace-nowrap"
                >
                  <ExternalLink className="h-4 w-4 shrink-0" aria-hidden="true" />
                  فتح الموقع مباشرة في المتصفح
                </a>
                <button
                  type="button"
                  onClick={() => {
                    setIframeLoaded(false);
                    setForceIframeDespiteBlock(true);
                    setAllowIframeOnce(true);
                  }}
                  className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 whitespace-nowrap"
                >
                  محاولة العرض هنا رغم ذلك
                </button>
              </div>
            )}
          </div>
        ) : showIframeGate ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-slate-950 px-6 py-6 text-center text-slate-200">
            <ShieldAlert className="h-8 w-8 text-amber-400" aria-hidden="true" />
            <div className="max-w-md space-y-1.5">
              <p className="text-sm font-semibold text-white">
                {resolvedItem.isVideo ? 'تشغيل عبر المشغّل المضمّن للموقع' : 'تنبيه خصوصية قبل فتح الصفحة الكاملة'}
              </p>
              <p className="text-xs leading-relaxed text-slate-300">
                البحث والصور وبث الملفات تمر عبر وسيط الخادم، لكن عرض{' '}
                {resolvedItem.isVideo ? 'مشغّل الفيديو المضمّن' : 'صفحة ويب تفاعلية كاملة'} (
                <bdi dir="ltr" className="font-mono text-slate-100">{resolvedItem.host}</bdi>) يتصل مباشرة من جهازك وسيظهر عنوان IP الخاص بك للموقع.
              </p>
            </div>
            {iframeSrc ? (
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setIframeLoaded(false);
                    setAllowIframeOnce(true);
                  }}
                  className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-lg bg-amber-500 px-4 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 whitespace-nowrap"
                >
                  <Globe className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {resolvedItem.isVideo ? 'متابعة وتشغيل الفيديو هنا' : 'متابعة وفتح الصفحة هنا'}
                </button>
                {safeExternalUrl && (
                  <a
                    href={safeExternalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => openInTelegramIfAvailable(e, safeExternalUrl)}
                    className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 whitespace-nowrap"
                  >
                    <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    فتح في المتصفح الخارجي
                  </a>
                )}
              </div>
            ) : (
              <p className="text-xs text-slate-400">الرابط غير صالح للعرض داخل المتصفح.</p>
            )}
          </div>
        ) : streamMode === 'iframe' ? (
          iframeSrc ? (
            <>
              {!iframeLoaded && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-950 text-slate-300">
                  <Loader2 className="h-6 w-6 animate-spin text-sky-400" aria-hidden="true" />
                </div>
              )}
              <iframe
                src={iframeSrc}
                title={resolvedItem.title}
                referrerPolicy="no-referrer"
                allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
                allowFullScreen
                sandbox="allow-scripts allow-same-origin allow-forms allow-presentation allow-popups"
                onLoad={() => setIframeLoaded(true)}
                className="h-full w-full border-0 bg-white"
              />
            </>
          ) : (
            <div className="flex h-full w-full items-center justify-center text-sm text-slate-400">
              الرابط غير صالح للعرض داخل المتصفح.
            </div>
          )
        ) : (
          <video
            ref={videoRef}
            controls
            playsInline
            preload="metadata"
            poster={posterSrc}
            onError={handlePlaybackFailure}
            className="h-full w-full bg-black object-contain"
          />
        )}
      </div>

      {/* Stream mode & external link utility strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {resolvedItem.isVideo ? (
            <>
              <span className={`inline-flex items-center gap-1.5 ${mutedText}`}>
                {streamMode === 'proxy' && (
                  <Shield
                    className={`h-3.5 w-3.5 shrink-0 ${dark ? 'text-emerald-400' : 'text-emerald-700'}`}
                    aria-hidden="true"
                  />
                )}
                <span>
                  المسار:{' '}
                  <strong className={dark ? 'font-medium text-slate-200' : 'font-medium text-slate-800'}>
                    {streamMode === 'proxy'
                      ? 'بث عبر وسيط الخادم (IP جهازك مخفي)'
                      : streamMode === 'direct'
                        ? 'اتصال مباشر من جهازك'
                        : 'مشغّل مضمّن (من اتصال جهازك)'}
                  </strong>
                </span>
              </span>
              <span aria-hidden="true" className={mutedText}>·</span>
              {privacyMode ? (
                streamMode === 'proxy' ? (
                  canTryDirect && (
                    <button
                      type="button"
                      onClick={switchToExplicitDirect}
                      className={`inline-flex min-h-[32px] items-center gap-1.5 font-medium underline-offset-4 hover:underline whitespace-nowrap ${
                        dark ? 'text-amber-300' : 'text-amber-800'
                      }`}
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      {safeEmbedUrl ? 'تشغيل عبر المشغّل المضمّن (يظهر IP جهازك)' : 'اتصال مباشر (يظهر IP جهازك)'}
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    onClick={retryViaProxy}
                    className={`inline-flex min-h-[32px] items-center gap-1.5 font-medium underline-offset-4 hover:underline whitespace-nowrap ${
                      dark ? 'text-sky-400' : 'text-sky-700'
                    }`}
                  >
                    <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                    العودة إلى وسيط الخادم
                  </button>
                )
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setStreamMode((prev) =>
                      prev === 'direct' ? 'proxy' : prev === 'proxy' ? 'iframe' : 'direct'
                    );
                  }}
                  className={`inline-flex min-h-[32px] items-center gap-1.5 font-medium underline-offset-4 hover:underline whitespace-nowrap ${
                    dark ? 'text-sky-400' : 'text-sky-700'
                  }`}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  تبديل مصدر البث
                </button>
              )}
            </>
          ) : (
            <span className={mutedText}>
              {showIframeGate || isWebpageEmbedBlocked
                ? 'لم يتم الاتصال بالموقع بعد؛ اختر الفتح داخل الصفحة أو في المتصفح الخارجي.'
                : 'عرض مباشر للصفحة (من اتصال جهازك). إذا ظهرت فارغة، استخدم زر الفتح الخارجي.'}
            </span>
          )}
        </div>

        {safeExternalUrl && (
          <a
            href={safeExternalUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => openInTelegramIfAvailable(e, safeExternalUrl)}
            className={`inline-flex min-h-[32px] items-center gap-1.5 font-medium underline-offset-4 hover:underline whitespace-nowrap ${
              dark ? 'text-slate-300 hover:text-white' : 'text-slate-700 hover:text-slate-950'
            }`}
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            {privacyMode ? 'فتح الرابط الأصلي (خارج الوسيط)' : 'فتح الرابط الأصلي'}
          </a>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className={`space-y-2.5 rounded-md border px-3 py-2.5 text-xs ${
            dark
              ? 'border-amber-800/80 bg-amber-950/60 text-amber-200'
              : 'border-amber-200 bg-amber-50 text-amber-900'
          }`}
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
          {proxyBlockedFallback && (
            <div className="flex flex-wrap items-center gap-2 pr-6">
              <button
                type="button"
                onClick={retryViaProxy}
                className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-md px-3 text-xs font-semibold whitespace-nowrap transition-colors ${
                  dark
                    ? 'bg-sky-600 text-white hover:bg-sky-500'
                    : 'bg-sky-700 text-white hover:bg-sky-800'
                }`}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                إعادة المحاولة عبر الوسيط
              </button>
              {canTryDirect && (
                <button
                  type="button"
                  onClick={switchToExplicitDirect}
                  className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-md border px-3 text-xs font-medium whitespace-nowrap transition-colors ${
                    dark
                      ? 'border-amber-700 bg-transparent text-amber-200 hover:bg-amber-900/40'
                      : 'border-amber-300 bg-white text-amber-950 hover:bg-amber-100/60'
                  }`}
                >
                  {safeEmbedUrl ? 'تشغيل عبر المشغّل المضمّن (يظهر IP جهازك)' : 'الاتصال المباشر (يظهر IP جهازك)'}
                </button>
              )}
              {safeExternalUrl && (
                <a
                  href={safeExternalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => openInTelegramIfAvailable(e, safeExternalUrl)}
                  className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-md border px-3 text-xs font-medium whitespace-nowrap transition-colors ${
                    dark
                      ? 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800'
                      : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                  }`}
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  فتح في المتصفح
                </a>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
