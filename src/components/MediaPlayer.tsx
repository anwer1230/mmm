import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { AlertCircle, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import type { PublicVideoItem } from '../types';
import { isSafeHttpUrl } from '../utils/format';

interface MediaPlayerProps {
  item: PublicVideoItem;
  autoPlay?: boolean;
  dark?: boolean;
}

type StreamMode = 'direct' | 'proxy' | 'iframe';

export function MediaPlayer({ item, autoPlay = true, dark = false }: MediaPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [resolvedItem, setResolvedItem] = useState<PublicVideoItem>(item);
  const [resolving, setResolving] = useState<boolean>(item.isVideo && !item.streamUrl);
  const [streamMode, setStreamMode] = useState<StreamMode>(() => {
    if (!item.isVideo) return 'iframe';
    if (item.mediaKind === 'hls') return 'proxy';
    if (item.mediaKind === 'embed' && !item.streamUrl) return 'iframe';
    return 'direct';
  });
  const [error, setError] = useState<string | null>(null);
  const [iframeLoaded, setIframeLoaded] = useState(false);

  // Sync and resolve stream URL lazily when item changes
  useEffect(() => {
    let cancelled = false;
    setResolvedItem(item);
    setError(null);
    setIframeLoaded(false);

    if (!item.isVideo) {
      setStreamMode('iframe');
      setResolving(false);
      return;
    }

    if (item.streamUrl) {
      if (item.mediaKind === 'embed' && item.streamUrl === item.url) {
        setStreamMode('iframe');
      } else if (item.mediaKind === 'hls') {
        setStreamMode('proxy');
      } else {
        setStreamMode('direct');
      }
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
        if (!next.isVideo || (next.mediaKind === 'embed' && (!next.streamUrl || next.streamUrl === next.url))) {
          setStreamMode('iframe');
        } else if (next.mediaKind === 'hls' || /\.m3u8(\?|$)/i.test(next.streamUrl || '')) {
          setStreamMode('proxy');
        } else {
          setStreamMode('direct');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'تعذر تحميل رابط البث.');
        if (item.mediaKind === 'embed') setStreamMode('iframe');
      })
      .finally(() => {
        if (!cancelled) setResolving(false);
      });

    return () => {
      cancelled = true;
    };
  }, [item]);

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

    const handleFallback = () => {
      if (streamMode === 'direct') {
        setStreamMode('proxy');
      } else if (resolvedItem.mediaKind === 'embed') {
        setStreamMode('iframe');
      } else {
        setError('تعذر تشغيل البث داخل المشغل (قد يمنع المصدر التشغيل المباشر). يمكنك فتح الرابط الأصلي في المتصفح.');
      }
    };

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
          handleFallback();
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
  }, [resolving, streamMode, resolvedItem, autoPlay]);

  const safeExternalUrl = isSafeHttpUrl(resolvedItem.url) ? resolvedItem.url : undefined;
  const mutedText = dark ? 'text-slate-400' : 'text-slate-600';

  return (
    <div className="space-y-3">
      <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-[#0B0F14]">
        {resolving ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 text-slate-300">
            <Loader2 className="h-7 w-7 animate-spin text-sky-400" aria-hidden="true" />
            <p className="text-sm">جاري تجهيز رابط البث المباشر…</p>
          </div>
        ) : streamMode === 'iframe' ? (
          safeExternalUrl ? (
            <>
              {!iframeLoaded && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-950 text-slate-300">
                  <Loader2 className="h-6 w-6 animate-spin text-sky-400" aria-hidden="true" />
                </div>
              )}
              <iframe
                src={safeExternalUrl}
                title={resolvedItem.title}
                referrerPolicy="no-referrer"
                allow="autoplay; fullscreen; picture-in-picture"
                allowFullScreen
                sandbox="allow-scripts allow-same-origin allow-forms allow-presentation"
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
            poster={isSafeHttpUrl(resolvedItem.thumbnail) ? resolvedItem.thumbnail : undefined}
            onError={() => {
              if (streamMode === 'direct') {
                setStreamMode('proxy');
              } else if (resolvedItem.mediaKind === 'embed') {
                setStreamMode('iframe');
              } else {
                setError('تعذر تشغيل هذا الفيديو داخل المشغل. جرّب فتحه مباشرة في المتصفح الخارجي.');
              }
            }}
            className="h-full w-full bg-black object-contain"
          />
        )}
      </div>

      {/* Stream mode & external link utility strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {resolvedItem.isVideo && (
            <>
              <span className={mutedText}>
                وضع العرض:{' '}
                <strong className={dark ? 'font-medium text-slate-200' : 'font-medium text-slate-800'}>
                  {streamMode === 'direct'
                    ? 'بث مباشر من المصدر'
                    : streamMode === 'proxy'
                      ? 'بث عبر وكيل الخادم'
                      : 'متصفح الصفحة'}
                </strong>
              </span>
              <span aria-hidden="true" className={mutedText}>·</span>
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
            </>
          )}
          {!resolvedItem.isVideo && (
            <span className={mutedText}>
              إذا لم تظهر الصفحة (بسبب سياسة منع التضمين في الموقع)، استخدم رابط الفتح الخارجي.
            </span>
          )}
        </div>

        {safeExternalUrl && (
          <a
            href={safeExternalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={`inline-flex min-h-[32px] items-center gap-1.5 font-medium underline-offset-4 hover:underline whitespace-nowrap ${
              dark ? 'text-slate-300 hover:text-white' : 'text-slate-700 hover:text-slate-950'
            }`}
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            فتح الرابط الأصلي
          </a>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
            dark
              ? 'border-amber-800/80 bg-amber-950/60 text-amber-200'
              : 'border-amber-200 bg-amber-50 text-amber-900'
          }`}
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}
