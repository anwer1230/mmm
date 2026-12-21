import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  Shield,
  ShieldAlert,
} from 'lucide-react';
import type { BotRuntimeStatus, ProxyProbeResult } from '../types';

export function BotSetupView() {
  const [status, setStatus] = useState<BotRuntimeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ProxyProbeResult | null>(null);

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

  const handleProxyCheck = async () => {
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await fetch('/api/proxy/check', { method: 'POST' });
      const data = (await res.json().catch(() => null)) as ProxyProbeResult | null;
      if (!data) {
        setProbeResult({
          ok: false,
          viaProxy: false,
          latencyMs: 0,
          error: 'تعذر قراءة نتيجة فحص مسار الخروج.',
        });
        return;
      }
      setProbeResult(data);
      void fetchStatus();
    } catch {
      setProbeResult({
        ok: false,
        viaProxy: false,
        latencyMs: 0,
        error: 'تعذر الاتصال بالخادم لتنفيذ فحص مسار الخروج.',
      });
    } finally {
      setProbing(false);
    }
  };

  const proxy = status?.privacy;

  return (
    <div className="space-y-10">
      <section className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-end">
        <div className="max-w-2xl">
          <h1 className="text-2xl font-bold tracking-tight text-slate-950 text-balance sm:text-3xl">
            إعداد البوت والخصوصية وملف البيئة
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-600 sm:text-base">
            خادم البوت ومحرك الاستخراج ووسيط البث (<span className="font-mono" dir="ltr">/watch</span>) جاهزون ويعملون من نفس هذا التطبيق. يقرأ الخادم ملف <span className="font-mono" dir="ltr">.env</span> تلقائياً عند التشغيل (ولا توجد أي حقول لإدخال التوكنات أو روابط البروكسي داخل الواجهة لحماية أسرارك).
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
            <h2 className="text-base font-bold text-slate-950">حالة بوت تيليجرام</h2>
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
                <dt className="text-slate-600">استخراج النص (صور وPDF)</dt>
                <dd className="text-xs font-semibold">
                  {status.engines.ocrConfigured ? (
                    <span className="inline-flex items-center gap-1.5 text-emerald-700">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      مفعّل
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-amber-700">
                      <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                      يتطلب GEMINI_API_KEY
                    </span>
                  )}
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

      {/* Privacy & outbound proxy status */}
      {proxy && (
        <section className="space-y-4 border-t border-slate-200 pt-8">
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
            <div className="max-w-2xl">
              <div className="flex items-center gap-2">
                <Shield className="h-4 w-4 text-sky-700" aria-hidden="true" />
                <h2 className="text-base font-bold text-slate-950">الخصوصية وتوجيه البروكسي الخارجي</h2>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-600 sm:text-sm">
                يمرّر وضع الخصوصية البحث والاستخراج والصور المصغرة وبث الفيديو (MP4/HLS) والتحميل عبر الخادم أو البروكسي الخارجي لإخفاء عنوان IP جهازك. لا يفعّل هذا التطبيق VPN على مستوى نظام تشغيل الجهاز؛ وتبقى صفحات الويب الكاملة والروابط الخارجية متصلة مباشرة من جهازك بعد تأكيدك الصريح.
              </p>
            </div>

            <button
              type="button"
              onClick={() => void handleProxyCheck()}
              disabled={probing}
              className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-2 self-start rounded-lg bg-slate-900 px-4 text-xs font-semibold text-white whitespace-nowrap transition-colors hover:bg-slate-800 disabled:opacity-60 sm:self-auto"
            >
              {probing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Activity className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              فحص مسار الخروج
            </button>
          </div>

          {proxy.proxyConfigWarning && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-950 sm:text-sm"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
              <span>{proxy.proxyConfigWarning}</span>
            </div>
          )}

          {proxy.proxyConfigured && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-950 sm:text-sm">
              ملاحظة: التطبيق والبوت مفتوحان للجميع، لذا يتشارك جميع المستخدمين نفس البروكسي الخارجي المضبوط.
              {!proxy.proxyStrict && ' عند تعطل البروكسي يرجع الخادم تلقائياً إلى اتصاله المباشر (ويبقى IP جهازك مخفياً) حتى لا يتوقف البحث.'}
            </div>
          )}

          {probeResult && (
            <div
              role="status"
              className={`rounded-lg border px-4 py-3 text-xs leading-relaxed sm:text-sm ${
                probeResult.ok
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                  : 'border-red-200 bg-red-50 text-red-900'
              }`}
            >
              {probeResult.ok ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <strong className="font-semibold">
                    {probeResult.viaProxy
                      ? `الاتصال ناجح عبر البروكسي الخارجي${probeResult.proxyLabel ? ` (${probeResult.proxyLabel})` : ''}`
                      : 'الاتصال ناجح عبر خادم التطبيق مباشرة (بدون بروكسي خارجي)'}
                  </strong>
                  <span aria-hidden="true" className="text-emerald-700/50">·</span>
                  <span className="font-mono tabular-nums" dir="ltr">{probeResult.latencyMs} ms</span>
                  {probeResult.exitIp && (
                    <>
                      <span aria-hidden="true" className="text-emerald-700/50">·</span>
                      <span>
                        عنوان الخروج:{' '}
                        <strong className="font-mono font-semibold tabular-nums" dir="ltr">
                          {probeResult.exitIp}
                        </strong>
                        {probeResult.masked ? ' (مقنّع جزئياً للخصوصية)' : ''}
                      </span>
                    </>
                  )}
                </div>
              ) : (
                <span>{probeResult.error || 'تعذر إتمام فحص مسار الخروج.'}</span>
              )}
            </div>
          )}

          <dl className="grid grid-cols-1 gap-x-10 border-t border-b border-slate-200 text-sm md:grid-cols-2">
            <div className="flex items-center justify-between gap-4 border-b border-slate-200 py-3">
              <dt className="text-slate-600">ملف <bdi dir="ltr" className="font-mono text-xs">.env</bdi> المحلي</dt>
              <dd className="text-xs font-semibold text-slate-900">
                {proxy.envFileLoaded ? 'تم العثور عليه وقراءته تلقائياً' : 'غير موجود (يقرأ متغيرات المنصة)'}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 border-b border-slate-200 py-3">
              <dt className="text-slate-600">وضع الخصوصية الافتراضي</dt>
              <dd className={`text-xs font-semibold ${proxy.privacyModeDefault ? 'text-emerald-700' : 'text-slate-700'}`}>
                {proxy.privacyModeDefault ? 'مفعّل تلقائياً' : 'متوقف افتراضياً'}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 border-b border-slate-200 py-3">
              <dt className="text-slate-600">البروكسي الخارجي</dt>
              <dd className="text-xs font-semibold text-slate-900 tabular-nums">
                {proxy.proxyConfigured
                  ? `مضبوط (${proxy.healthyProxyCount}/${proxy.proxyCount} جاهز${proxy.proxyProtocols.length ? ` · ${proxy.proxyProtocols.join(', ')}` : ''})`
                  : 'غير مضبوط (وسيط الخادم فقط)'}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 border-b border-slate-200 py-3">
              <dt className="text-slate-600">الرجوع المباشر من جهازك</dt>
              <dd className="text-xs font-semibold text-slate-900">
                {proxy.allowDirectFallback ? 'مسموح' : 'ممنوع تلقائياً (يطلب تأكيدك)'}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-3 md:col-span-2">
              <dt className="text-slate-600">التعامل مع تعطل البروكسي الصادر (<bdi dir="ltr" className="font-mono text-xs">PROXY_STRICT</bdi>)</dt>
              <dd className="text-xs font-semibold text-slate-900">
                {proxy.proxyStrict ? 'توقف صارم عند التعطل' : 'رجوع تلقائي لاتصال الخادم المباشر (IP جهازك يبقى مخفياً)'}
              </dd>
            </div>
          </dl>
        </section>
      )}

      {/* 3-step secure activation checklist */}
      <section className="space-y-4 border-t border-slate-200 pt-8">
        <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-950 sm:text-sm">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
          <span>
            قبل التفعيل، لا تستخدم أي توكن تم لصقه في المحادثة سابقاً؛ ألغِه من <span className="font-mono" dir="ltr">@BotFather</span> وأصدر توكناً جديداً. ولا تحفظ أسرارك الحقيقية داخل <span className="font-mono" dir="ltr">.env.example</span> أو داخل الكود؛ فملف <span className="font-mono" dir="ltr">.env</span> مستبعد تلقائياً من Git.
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
            <h3 className="mt-1 text-sm font-semibold text-slate-950">تعبئة <bdi dir="ltr" className="font-mono">.env</bdi> أو الأسرار السحابية</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
              محلياً أو على VPS: انسخ <span className="font-mono" dir="ltr">.env.example</span> إلى <span className="font-mono" dir="ltr">.env</span> وضع قيمك (يقرؤها التطبيق تلقائياً عبر <span className="font-mono" dir="ltr">dotenv</span>). وفي Render أو AI Studio: أضفها في <strong className="font-semibold text-slate-900">Environment / Secrets</strong>.
            </p>
          </li>

          <li className="border-t border-slate-300 pt-4">
            <p className="font-mono text-xs text-sky-700">03</p>
            <h3 className="mt-1 text-sm font-semibold text-slate-950">إعادة التشغيل والفحص</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
              أعد تشغيل الخادم، اضغط «فحص مسار الخروج» أعلاه للتحقق من عنوان الخروج، ثم أرسل <span className="font-mono" dir="ltr">/start</span> أو <span className="font-mono" dir="ltr">/privacy</span> للبوت.
            </p>
          </li>
        </ol>
      </section>

      {/* Environment variables reference */}
      <section className="space-y-3 border-t border-slate-200 pt-8">
        <div className="max-w-2xl">
          <h2 className="text-base font-bold text-slate-950">
            المتغيرات المعرّفة في ملف <bdi dir="ltr" className="font-mono">.env.example</bdi>
          </h2>
          <p className="mt-1 text-xs text-slate-600">
            يتم تحميل هذه المتغيرات تلقائياً من <span className="font-mono" dir="ltr">.env</span> عند بدء التشغيل، مع أولوية لمتغيرات بيئة الاستضافة (Render / AI Studio) إن وُجدت.
          </p>
        </div>
        <div className="overflow-x-auto border-t border-b border-slate-200 bg-white">
          <table className="w-full min-w-[600px] text-right text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                <th className="px-4 py-2.5">اسم المتغير</th>
                <th className="px-4 py-2.5">الضرورة / الافتراضي</th>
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
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">GEMINI_API_KEY</td>
                <td className="px-4 py-3 font-medium text-slate-900 whitespace-nowrap">لاستخراج النص</td>
                <td className="px-4 py-3 text-slate-600">مفتاح Gemini على الخادم لاستخراج النص الكامل حرفياً من الصور وملفات PDF المرسلة للبوت.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">TELEGRAM_MODE</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap font-mono text-xs" dir="ltr">polling</td>
                <td className="px-4 py-3 text-slate-600">أو <span className="font-mono" dir="ltr">webhook</span> للاستضافة السحابية العامة مثل Render.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">PUBLIC_BASE_URL</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap">اختياري</td>
                <td className="px-4 py-3 text-slate-600">رابط HTTPS العام لبناء روابط المشغل المصغر <span className="font-mono" dir="ltr">/watch</span> (يعتمد تلقائياً على <span className="font-mono" dir="ltr">APP_URL</span> أو <span className="font-mono" dir="ltr">RENDER_EXTERNAL_URL</span>).</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">TELEGRAM_WEBHOOK_SECRET</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap">تلقائي</td>
                <td className="px-4 py-3 text-slate-600">رمز سري للتحقق من أن طلبات Webhook واردة فعلياً من تيليجرام.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">PRIVACY_MODE_DEFAULT</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap font-mono text-xs" dir="ltr">true</td>
                <td className="px-4 py-3 text-slate-600">تفعيل تمرير بث الفيديو (MP4/HLS) والصور المصغرة عبر وسيط الخادم تلقائياً.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">ALLOW_DIRECT_FALLBACK</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap font-mono text-xs" dir="ltr">false</td>
                <td className="px-4 py-3 text-slate-600">عند <span className="font-mono" dir="ltr">false</span> يمنع التحويل الصامت للاتصال المباشر عند تعذر البث عبر الوسيط، ويطلب موافقتك أولاً.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">OUTBOUND_PROXY_URL</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap">اختياري (سري)</td>
                <td className="px-4 py-3 text-slate-600">رابط بروكسي خارجي (<span className="font-mono" dir="ltr">http / https / socks4 / socks5 / socks5h</span>) لتوجيه جميع اتصالات الخادم و<span className="font-mono" dir="ltr">yt-dlp</span> عبره.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">OUTBOUND_PROXIES_JSON</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap">اختياري (سري)</td>
                <td className="px-4 py-3 text-slate-600">مصفوفة JSON لبروكسيات إضافية للتبديل التلقائي عند تعطل البروكسي الرئيسي.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">PROXY_STRICT</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap font-mono text-xs" dir="ltr">false</td>
                <td className="px-4 py-3 text-slate-600">عند <span className="font-mono" dir="ltr">false</span> يرجع الخادم تلقائياً لاتصاله المباشر إذا تعطل البروكسي الخارجي (ويظل IP جهازك مخفياً). اجعله <span className="font-mono" dir="ltr">true</span> فقط إذا أردت إيقاف الطلبات عند تعطل البروكسي.</td>
              </tr>
              <tr>
                <td className="px-4 py-3 font-mono text-xs text-slate-900" dir="ltr">PROXY_ALLOW_UNRESOLVED_DNS</td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap font-mono text-xs" dir="ltr">false</td>
                <td className="px-4 py-3 text-slate-600">يبقي فحص DNS المحلي مفعلاً لحجب العناوين الداخلية حتى مع البروكسي؛ لا تفعّله إلا إذا كانت شبكتك تعتمد على <span className="font-mono" dir="ltr">socks5h</span> لحل النطاقات عن بُعد.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
