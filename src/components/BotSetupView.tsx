import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import type { BotRuntimeStatus } from '../types';

export function BotSetupView() {
  const [status, setStatus] = useState<BotRuntimeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/bot/status');
      const data = (await res.json().catch(() => null)) as BotRuntimeStatus | null;
      if (!res.ok || !data) throw new Error('تعذر قراءة حالة الخادم.');
      setStatus(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'حدث خطأ أثناء تحديث الحالة.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  return (
    <div className="space-y-10">
      <section className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-end">
        <div className="max-w-2xl">
          <h1 className="text-2xl font-bold tracking-tight text-slate-950 text-balance sm:text-3xl">
            إعداد وتشغيل بوت تيليجرام
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-600 sm:text-base">
            خادم البوت ومحرك الاستخراج الهجين ومشغل البث المصغر (<span className="font-mono" dir="ltr">/watch</span>) جاهزون ويعملون من نفس هذا التطبيق. لا توجد أي حقول لإدخال التوكن في الواجهة لحماية حسابك؛ يُقرأ التوكن حصراً من المتغيرات السرية للخادم.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchStatus()}
          disabled={loading}
          className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-2 self-start rounded-lg border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 whitespace-nowrap hover:bg-slate-50 disabled:opacity-60 sm:self-auto"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          تحديث
        </button>
      </section>

      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {/* Runtime configuration summary */}
      {status && (
        <section className="grid grid-cols-1 gap-10 lg:grid-cols-2">
          <div>
            <h2 className="text-base font-bold text-slate-950">حالة الاتصال الحالية</h2>
            <dl className="mt-3 divide-y divide-slate-200 border-t border-b border-slate-200 text-sm">
              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-slate-600">البوت</dt>
                <dd>
                  <a
                    href={status.botLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    dir="ltr"
                    className="inline-flex items-center gap-1 font-mono text-xs font-medium text-sky-700 hover:underline"
                  >
                    @{status.username}
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                </dd>
              </div>

              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-slate-600">توكن TELEGRAM_BOT_TOKEN</dt>
                <dd className="text-xs font-semibold">
                  {status.configured ? (
                    <span className="inline-flex items-center gap-1.5 text-emerald-700">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      مضبوط
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-amber-700">
                      <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                      غير مضاف بعد
                    </span>
                  )}
                </dd>
              </div>

              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-slate-600">اتصال تيليجرام</dt>
                <dd className="text-xs font-semibold">
                  {status.running ? (
                    <span className="inline-flex items-center gap-1.5 text-emerald-700">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      متصل ({status.mode === 'webhook' ? 'Webhook' : 'Polling'})
                    </span>
                  ) : (
                    <span className="text-slate-600">متوقف (بانتظار التوكن)</span>
                  )}
                </dd>
              </div>

              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-slate-600">رابط المشغل المصغر</dt>
                <dd className="max-w-[260px] truncate font-mono text-xs text-slate-800" dir="ltr">
                  {status.baseUrl ? `${status.baseUrl}/watch` : `${window.location.origin}/watch`}
                </dd>
              </div>
            </dl>

            {status.lastError && (
              <p className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                {status.lastError}
              </p>
            )}
          </div>

          <div>
            <h2 className="text-base font-bold text-slate-950">محركات الاستخراج والحدود</h2>
            <dl className="mt-3 divide-y divide-slate-200 border-t border-b border-slate-200 text-sm">
              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-slate-600">محرك yt-dlp</dt>
                <dd className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                  {status.engines.ytdlpAvailable ? (
                    <>
                      <span>جاهز</span>
                      {status.engines.ytdlpVersion && (
                        <span className="font-mono font-normal text-slate-600 tabular-nums" dir="ltr">
                          ({status.engines.ytdlpVersion})
                        </span>
                      )}
                    </>
                  ) : (
                    <span>غير متوفر</span>
                  )}
                </dd>
              </div>

              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-slate-600">محرك ffmpeg (الدمج و480p)</dt>
                <dd className="text-xs font-semibold text-slate-900">
                  {status.engines.ffmpegAvailable ? 'جاهز ومثبّت' : 'غير متوفر'}
                </dd>
              </div>

              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-slate-600">حد الرفع داخل محادثة تيليجرام</dt>
                <dd className="font-mono text-xs text-slate-800 tabular-nums" dir="ltr">
                  {status.limits.telegramMaxUploadMb} MB
                </dd>
              </div>

              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-slate-600">حجم الصفحة / حد القائمة</dt>
                <dd className="text-xs text-slate-800 tabular-nums">
                  {status.limits.pageSizeTelegram} فيديوهات · حتى {status.limits.maxPlaylistItems} فيديو
                </dd>
              </div>

              <div className="flex items-center justify-between gap-4 py-3">
                <dt className="text-slate-600">صلاحية الجلسة المؤقتة</dt>
                <dd className="text-xs text-slate-800 tabular-nums">
                  {status.limits.cacheTtlMinutes} دقيقة
                </dd>
              </div>
            </dl>
          </div>
        </section>
      )}

      {/* 3-step secure activation checklist */}
      <section className="space-y-4 border-t border-slate-200 pt-8">
        <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-950 sm:text-sm">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
          <span>
            قبل التفعيل، لا تستخدم التوكن الذي أرسلته في المحادثة؛ ألغِه من <span className="font-mono" dir="ltr">@BotFather</span> وأصدر توكناً جديداً لأن أي شخص يملك التوكن يستطيع التحكم في البوت.
          </span>
        </div>

        <h2 className="text-lg font-bold text-slate-950">خطوات التفعيل في 3 دقائق</h2>
        <ol className="grid grid-cols-1 gap-6 md:grid-cols-3">
          <li className="border-t border-slate-300 pt-4">
            <p className="font-mono text-xs text-sky-700">01</p>
            <h3 className="mt-1 text-sm font-semibold text-slate-950">تدوير التوكن في تيليجرام</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
              افتح <span className="font-mono" dir="ltr">@BotFather</span>، أرسل الأمر <span className="font-mono" dir="ltr">/revoke</span>، اختر <span className="font-mono" dir="ltr">@Downloadanwer_bot</span>، ثم انسخ التوكن الجديد فقط.
            </p>
          </li>

          <li className="border-t border-slate-300 pt-4">
            <p className="font-mono text-xs text-sky-700">02</p>
            <h3 className="mt-1 text-sm font-semibold text-slate-950">إضافته في المتغيرات السرية</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
              من إعدادات التطبيق افتح <strong className="font-semibold text-slate-900">Settings → Secrets</strong> وأضف المتغير <span className="font-mono" dir="ltr">TELEGRAM_BOT_TOKEN</span> بقيمة التوكن الجديد. عند النشر العام يمكن أيضاً تعيين <span className="font-mono" dir="ltr">TELEGRAM_MODE=webhook</span>.
            </p>
          </li>

          <li className="border-t border-slate-300 pt-4">
            <p className="font-mono text-xs text-sky-700">03</p>
            <h3 className="mt-1 text-sm font-semibold text-slate-950">تجربة البوت مباشرة</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
              أعد تشغيل الخادم، ثم افتح البوت وأرسل <span className="font-mono" dir="ltr">/start</span> أو أي رابط فيديو أو صفحة ويب. ستظهر أزرار المشاهدة والتحميل (متوسطة / عالية فقط) وتصفح الصفحات تلقائياً.
            </p>
          </li>
        </ol>
      </section>

      {/* Environment variables reference */}
      <section className="space-y-3 border-t border-slate-200 pt-8">
        <h2 className="text-base font-bold text-slate-950">المتغيرات البيئية المدعومة</h2>
        <div className="overflow-x-auto border-t border-b border-slate-200 bg-white">
          <table className="w-full min-w-[560px] text-right text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                <th className="px-4 py-2.5">اسم المتغير</th>
                <th className="px-4 py-2.5">الضرورة</th>
                <th className="px-4 py-2.5">الوظيفة</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 text-xs sm:text-sm">
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">TELEGRAM_BOT_TOKEN</td>
                <td className="px-4 py-3 font-medium text-slate-900 whitespace-nowrap">مطلوب للبوت</td>
                <td className="px-4 py-3 text-slate-600">توكن البوت الجديد من BotFather لتشغيل الاستقبال والرد في تيليجرام.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">TELEGRAM_MODE</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap">اختياري</td>
                <td className="px-4 py-3 text-slate-600">الافتراضي <span className="font-mono" dir="ltr">polling</span>، أو <span className="font-mono" dir="ltr">webhook</span> للاستضافة السحابية العامة.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">PUBLIC_BASE_URL</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap">اختياري</td>
                <td className="px-4 py-3 text-slate-600">رابط HTTPS العام لبناء روابط المشغل المصغر <span className="font-mono" dir="ltr">/watch</span> (يأخذ <span className="font-mono" dir="ltr">APP_URL</span> تلقائياً).</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">TELEGRAM_WEBHOOK_SECRET</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap">اختياري</td>
                <td className="px-4 py-3 text-slate-600">رمز سري للتحقق من أن طلبات Webhook واردة فعلياً من تيليجرام (يُولّد تلقائياً عند تركه فارغاً).</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
