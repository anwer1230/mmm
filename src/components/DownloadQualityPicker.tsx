import { useState } from 'react';
import { AlertCircle, Check, Download, Loader2, Monitor, Smartphone } from 'lucide-react';
import type { Quality } from '../types';
import { apiFetch } from '../utils/apiClient';

interface DownloadQualityPickerProps {
  itemId: string;
  title: string;
  dark?: boolean;
  onCancel?: () => void;
}

export function DownloadQualityPicker({
  itemId,
  title,
  dark = false,
  onCancel,
}: DownloadQualityPickerProps) {
  const [busyQuality, setBusyQuality] = useState<Quality | null>(null);
  const [doneQuality, setDoneQuality] = useState<Quality | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleDownload = async (quality: Quality) => {
    setBusyQuality(quality);
    setDoneQuality(null);
    setError(null);

    try {
      const endpoint = `/api/download/${encodeURIComponent(itemId)}?quality=${quality}`;
      const response = await apiFetch(endpoint);

      const contentType = response.headers.get('content-type') ?? '';
      if (!response.ok || contentType.includes('application/json')) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || 'تعذر تجهيز الملف للتحميل.');
      }

      const blob = await response.blob();
      const disposition = response.headers.get('content-disposition') ?? '';
      const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
      const asciiMatch = /filename="([^"]+)"/i.exec(disposition);
      const fallbackName = `${title.slice(0, 50) || 'video'}_${quality === 'medium' ? '480p' : '1080p'}.mp4`;
      const filename = utf8Match
        ? decodeURIComponent(utf8Match[1])
        : asciiMatch
          ? asciiMatch[1]
          : fallbackName;

      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
      setDoneQuality(quality);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'حدث خطأ أثناء التحميل.');
    } finally {
      setBusyQuality(null);
    }
  };

  const containerClass = dark
    ? 'border border-slate-800 bg-slate-900/90 text-slate-100'
    : 'border border-slate-200 bg-slate-50 text-slate-900';

  const mutedClass = dark ? 'text-slate-400' : 'text-slate-600';

  const optionBase = dark
    ? 'border border-slate-700 bg-slate-950/70 text-white hover:border-sky-500 hover:bg-slate-800'
    : 'border border-slate-300 bg-white text-slate-900 hover:border-sky-600 hover:bg-sky-50/40';

  const optionHigh = dark
    ? 'border border-sky-600 bg-sky-600 text-white hover:bg-sky-500'
    : 'border border-sky-700 bg-sky-700 text-white hover:bg-sky-800';

  return (
    <div className={`rounded-lg p-4 ${containerClass}`}>
      <div className="mb-3 flex items-center justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold">اختر جودة التحميل</h3>
          <p className={`mt-0.5 text-xs ${mutedClass}`}>
            الخيارات المعتمدة للتحميل: متوسطة أو عالية الجودة فقط.
          </p>
        </div>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className={`min-h-[36px] shrink-0 whitespace-nowrap text-xs font-medium underline-offset-4 hover:underline ${mutedClass}`}
          >
            إلغاء
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <button
          type="button"
          disabled={busyQuality !== null}
          onClick={() => void handleDownload('medium')}
          className={`flex min-h-[52px] items-center justify-between gap-3 rounded-md px-4 py-3 text-right transition-colors duration-150 disabled:opacity-60 ${optionBase}`}
        >
          <span className="flex items-center gap-3">
            <Smartphone className="h-4 w-4 shrink-0 text-sky-500" aria-hidden="true" />
            <span>
              <span className="block text-sm font-semibold whitespace-nowrap">جودة متوسطة</span>
              <span className={`block text-xs tabular-nums ${mutedClass}`}>
                حتى 480p · حجم أصغر
              </span>
            </span>
          </span>
          {busyQuality === 'medium' ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sky-500" aria-hidden="true" />
          ) : doneQuality === 'medium' ? (
            <Check className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden="true" />
          ) : (
            <Download className="h-4 w-4 shrink-0 opacity-70" aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          disabled={busyQuality !== null}
          onClick={() => void handleDownload('high')}
          className={`flex min-h-[52px] items-center justify-between gap-3 rounded-md px-4 py-3 text-right transition-colors duration-150 disabled:opacity-60 ${optionHigh}`}
        >
          <span className="flex items-center gap-3">
            <Monitor className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              <span className="block text-sm font-semibold whitespace-nowrap">جودة عالية</span>
              <span className="block text-xs text-sky-100 tabular-nums">
                حتى 1080p · أعلى وضوح
              </span>
            </span>
          </span>
          {busyQuality === 'high' ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
          ) : doneQuality === 'high' ? (
            <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <Download className="h-4 w-4 shrink-0 opacity-90" aria-hidden="true" />
          )}
        </button>
      </div>

      {busyQuality && (
        <p className={`mt-3 text-xs ${mutedClass}`}>
          جاري تجهيز الملف بالجودة {busyQuality === 'medium' ? 'المتوسطة' : 'العالية'} على الخادم… قد يستغرق الأمر بضع ثوانٍ حسب حجم الفيديو.
        </p>
      )}

      {error && (
        <div
          role="alert"
          className={`mt-3 flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
            dark
              ? 'border-red-900/80 bg-red-950/60 text-red-200'
              : 'border-red-200 bg-red-50 text-red-800'
          }`}
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}
