import { useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, ShieldAlert } from 'lucide-react';
import { AUDIT_FINDINGS, REQUIREMENTS_MATRIX } from '../data/auditData';
import type { AuditSeverity } from '../types';

type FilterValue = 'all' | AuditSeverity;

export function AuditView() {
  const [filter, setFilter] = useState<FilterValue>('all');

  const counts = useMemo(() => {
    const critical = AUDIT_FINDINGS.filter((f) => f.severity === 'critical').length;
    const medium = AUDIT_FINDINGS.filter((f) => f.severity === 'medium').length;
    const pass = AUDIT_FINDINGS.filter((f) => f.severity === 'pass').length;
    return { critical, medium, pass, total: AUDIT_FINDINGS.length };
  }, []);

  const visibleFindings = useMemo(() => {
    if (filter === 'all') return AUDIT_FINDINGS;
    return AUDIT_FINDINGS.filter((f) => f.severity === filter);
  }, [filter]);

  const filterOptions: Array<{ value: FilterValue; label: string; count: number }> = [
    { value: 'all', label: 'الكل', count: counts.total },
    { value: 'critical', label: 'حرج', count: counts.critical },
    { value: 'medium', label: 'متوسط', count: counts.medium },
    { value: 'pass', label: 'صحيح', count: counts.pass },
  ];

  return (
    <div className="space-y-10">
      {/* Executive verdict */}
      <section className="space-y-4 border-b border-slate-200 pb-8">
        <p className="text-xs font-semibold text-amber-800">الحكم النهائي على الكود المرسل</p>
        <h1 className="max-w-3xl text-2xl font-bold tracking-tight text-slate-950 text-balance sm:text-3xl">
          صحيح جزئياً من حيث الفكرة، لكنه غير جاهز للتشغيل الفعلي ويحتاج إصلاحات جوهرية
        </h1>
        <p className="max-w-3xl text-sm leading-relaxed text-slate-600 sm:text-base">
          الهيكل الهجين المقترح (yt-dlp ثم فحص HTML ثم فتح الصفحة) وحصر التحميل في جودتين فقط (متوسطة وعالية) يطابقان المطلوب. في المقابل، يحتوي الكود على 7 أخطاء حرجة ستؤدي لتعطّل الرسائل عند وجود رموز، أو تجميد البوت أثناء التحميل، أو فشل بث m3u8، أو تعليق رسالة الانتظار عند أي خطأ من الموقع، إضافة إلى غياب تصفح الصفحات وزر الرجوع للقائمة.
        </p>

        {/* Token revocation warning (flat hairline box, no thick left border) */}
        <div
          role="note"
          className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3.5 text-sm text-amber-950"
        >
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" aria-hidden="true" />
          <div>
            <p className="font-semibold">تنبيه أمني عاجل بخصوص توكن البوت</p>
            <p className="mt-1 text-xs leading-relaxed text-amber-900 sm:text-sm">
              بما أنك لصقت توكن <span className="font-mono" dir="ltr">@Downloadanwer_bot</span> مباشرة داخل الرسالة، افتح <span className="font-mono" dir="ltr">@BotFather</span> في تيليجرام وأرسل <span className="font-mono" dir="ltr">/revoke</span> لاستبداله فوراً بتوكن جديد. لم يُحفظ التوكن في أي ملف داخل هذا المشروع؛ أضف التوكن الجديد فقط داخل <strong className="font-semibold">Settings → Secrets</strong> باسم <span className="font-mono" dir="ltr">TELEGRAM_BOT_TOKEN</span>.
            </p>
          </div>
        </div>

        {/* 4-column unboxed hairline summary strip */}
        <div className="grid grid-cols-2 gap-6 pt-4 sm:grid-cols-4">
          <div className="border-t border-slate-200 pt-3">
            <p className="text-2xl font-bold text-red-700 tabular-nums">{counts.critical}</p>
            <p className="mt-0.5 text-xs text-slate-600">أخطاء حرجة تم إصلاحها</p>
          </div>
          <div className="border-t border-slate-200 pt-3">
            <p className="text-2xl font-bold text-amber-700 tabular-nums">{counts.medium}</p>
            <p className="mt-0.5 text-xs text-slate-600">ملاحظات متوسطة</p>
          </div>
          <div className="border-t border-slate-200 pt-3">
            <p className="text-2xl font-bold text-emerald-700 tabular-nums">{counts.pass}</p>
            <p className="mt-0.5 text-xs text-slate-600">نقاط صحيحة في التصميم</p>
          </div>
          <div className="border-t border-slate-200 pt-3">
            <p className="text-2xl font-bold text-slate-900 tabular-nums">2</p>
            <p className="mt-0.5 text-xs text-slate-600">جودات تحميل معتمدة فقط</p>
          </div>
        </div>
      </section>

      {/* Requirement-by-requirement matrix */}
      <section className="space-y-4">
        <h2 className="text-lg font-bold text-slate-950">مقارنة المطلوب بما تم تنفيذه</h2>
        <div className="overflow-x-auto border-t border-b border-slate-200 bg-white">
          <table className="w-full min-w-[680px] text-right text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                <th className="px-4 py-3">المتطلب</th>
                <th className="px-4 py-3 whitespace-nowrap">الحالة سابقاً</th>
                <th className="px-4 py-3">في الكود المرسل</th>
                <th className="px-4 py-3">في التنفيذ الفعلي الحالي</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 align-top">
              {REQUIREMENTS_MATRIX.map((row) => (
                <tr key={row.requirement}>
                  <td className="px-4 py-3.5 font-medium text-slate-900">{row.requirement}</td>
                  <td className="px-4 py-3.5 whitespace-nowrap">
                    {row.originalStatus === 'pass' && (
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        مطابق
                      </span>
                    )}
                    {row.originalStatus === 'partial' && (
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700">
                        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                        جزئي
                      </span>
                    )}
                    {row.originalStatus === 'fail' && (
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-700">
                        <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                        غير مكتمل
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3.5 text-xs leading-relaxed text-slate-600">{row.originalNote}</td>
                  <td className="px-4 py-3.5 text-xs leading-relaxed text-slate-800">{row.currentNote}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Detailed findings */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 className="text-lg font-bold text-slate-950">تفاصيل الملاحظات والإصلاحات</h2>

          <div
            role="tablist"
            aria-label="تصفية الملاحظات حسب الأهمية"
            className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-1"
          >
            {filterOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={filter === opt.value}
                onClick={() => setFilter(opt.value)}
                className={`min-h-[34px] rounded-md px-3 text-xs font-medium whitespace-nowrap tabular-nums transition-colors ${
                  filter === opt.value
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-950'
                }`}
              >
                {opt.label} ({opt.count})
              </button>
            ))}
          </div>
        </div>

        <div className="divide-y divide-slate-200 border-t border-b border-slate-200 bg-white">
          {visibleFindings.map((finding, index) => (
            <article key={finding.id} className="px-5 py-5">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                <span className="font-mono text-slate-400 tabular-nums">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <span aria-hidden="true" className="text-slate-300">·</span>
                {finding.severity === 'critical' && (
                  <span className="inline-flex items-center gap-1 font-semibold text-red-700">
                    <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    حرج
                  </span>
                )}
                {finding.severity === 'medium' && (
                  <span className="inline-flex items-center gap-1 font-semibold text-amber-700">
                    <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                    متوسط
                  </span>
                )}
                {finding.severity === 'pass' && (
                  <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    صحيح
                  </span>
                )}
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="text-slate-600">{finding.category}</span>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="font-mono text-slate-500" dir="ltr">
                  {finding.location}
                </span>
              </div>

              <h3 className="mt-2 text-base font-semibold text-slate-950">{finding.title}</h3>

              <div className="mt-3 grid grid-cols-1 gap-4 text-sm leading-relaxed md:grid-cols-2">
                <div>
                  <p className="text-xs font-semibold text-slate-500">
                    {finding.severity === 'pass' ? 'الملاحظة' : 'المشكلة في الكود المرسل'}
                  </p>
                  <p className="mt-1 text-slate-700">{finding.problem}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold text-slate-500">
                    {finding.severity === 'pass' ? 'في النسخة الحالية' : 'الإصلاح المُطبّق'}
                  </p>
                  <p className="mt-1 text-slate-900">{finding.fix}</p>
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
