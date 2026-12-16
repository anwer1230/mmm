import { useEffect, useState } from 'react';
import { Film, Globe, Play } from 'lucide-react';
import { isProxiedThumbnailUrl } from '../utils/apiClient';
import { formatDuration, isSafeHttpUrl } from '../utils/format';

interface VideoThumbnailProps {
  src?: string;
  alt: string;
  host: string;
  durationSec?: number;
  isVideo: boolean;
  showPlayHint?: boolean;
  className?: string;
}

export function VideoThumbnail({
  src,
  alt,
  host,
  durationSec,
  isVideo,
  showPlayHint = false,
  className = 'aspect-video',
}: VideoThumbnailProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const validSrc = (isProxiedThumbnailUrl(src) || isSafeHttpUrl(src)) && !failed ? src : null;
  const duration = formatDuration(durationSec);

  return (
    <div
      className={`relative overflow-hidden bg-slate-900 text-slate-300 select-none ${className}`}
    >
      {validSrc ? (
        <img
          src={validSrc}
          alt={alt}
          referrerPolicy="no-referrer"
          loading="lazy"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 px-3 text-center">
          {isVideo ? (
            <Film className="h-7 w-7 text-slate-400" strokeWidth={1.6} aria-hidden="true" />
          ) : (
            <Globe className="h-7 w-7 text-slate-400" strokeWidth={1.6} aria-hidden="true" />
          )}
          <span className="max-w-full truncate font-mono text-xs text-slate-400" dir="ltr">
            {host}
          </span>
        </div>
      )}

      {(showPlayHint || duration) && (
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-black/15 to-transparent" />
      )}

      {showPlayHint && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-slate-950/80 text-white transition-transform duration-150">
            <Play className="h-5 w-5 translate-x-[-1px] fill-current" aria-hidden="true" />
          </span>
        </div>
      )}

      {duration && (
        <span
          className="pointer-events-none absolute bottom-2 left-2 bg-black/80 px-1.5 py-0.5 font-mono text-xs font-medium text-white tabular-nums"
          dir="ltr"
        >
          {duration}
        </span>
      )}
    </div>
  );
}
