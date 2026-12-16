import { useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { FIXED_DOCKERFILE, FIXED_REQUIREMENTS_TXT } from '../data/auditData';
import { FIXED_BOT_PY } from '../data/fixedBotPy';
import { downloadTextFile } from '../utils/format';

type FileKey = 'bot.py' | 'requirements.txt' | 'Dockerfile';

const FILES: Record<FileKey, { label: string; summary: string; content: string }> = {
  'bot.py': {
    label: 'bot.py',
    summary: 'النسخة المصححة الكاملة شاملةً البحث الشامل (DuckDuckGo و ytsearch15)، تنقية الأسماء، البحث داخل موقع، أولوية المترجم، وقراءة ملف .env تلقائياً (python-dotenv)، ودعم البروكسي الخارجي (HTTP/SOCKS)، ووسيط البث والصور (/stream و /thumb)، وقائمة تيليجرام المسموحة، والأمر /privacy.',
    content: FIXED_BOT_PY,
  },
  'requirements.txt': {
    label: 'requirements.txt',
    summary: 'المكتبات المطلوبة متضمنة python-dotenv لقراءة .env، وPySocks لبروكسيات SOCKS، وduckduckgo-search، وخادم waitress للإنتاج.',
    content: FIXED_REQUIREMENTS_TXT,
  },
  Dockerfile: {
    label: 'Dockerfile',
    summary: 'ملف حاوية جاهز لـ Render أو أي خادم يتضمن تثبيت ffmpeg تلقائياً لدمج الصوت والصورة.',
    content: FIXED_DOCKERFILE,
  },
};

export function FixedCodeView() {
  const [activeFile, setActiveFile] = useState<FileKey>('bot.py');
  const [copied, setCopied] = useState(false);

  const current = FILES[activeFile];
  const lineCount = current.content.split('\n').length;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(current.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="space-y-6">
      <section className="border-b border-slate-200 pb-6">
        <h1 className="text-2xl font-bold tracking-tight text-slate-950 text-balance sm:text-3xl">
          الكود المصحح الجاهز للاستضافة
        </h1>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-slate-600 sm:text-base">
          يعمل البوت فعلياً بالفعل داخل هذا التطبيق بمجرد إضافة التوكن في الإعدادات السرية. وإذا أردت أيضاً تشغيل نسخة مستقلة بلغة Python على Render أو VPS، فهذه الملفات الثلاثة جاهزة وخالية من التوكنات الثابتة ومُعالَج فيها كل خطأ ورد في التقييم.
        </p>
      </section>

      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="tablist"
            aria-label="ملفات البوت المصححة"
            className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-1"
          >
            {(Object.keys(FILES) as FileKey[]).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={activeFile === key}
                onClick={() => {
                  setActiveFile(key);
                  setCopied(false);
                }}
                dir="ltr"
                className={`min-h-[36px] rounded-md px-3.5 font-mono text-xs font-medium whitespace-nowrap transition-colors ${
                  activeFile === key
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-950'
                }`}
              >
                {FILES[key].label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 whitespace-nowrap hover:bg-slate-50"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                  تم النسخ
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  نسخ الملف
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => downloadTextFile(activeFile, current.content)}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-sky-700 px-4 text-xs font-semibold text-white whitespace-nowrap hover:bg-sky-800"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              تنزيل {activeFile}
            </button>
          </div>
        </div>

        <p className="text-xs text-slate-600 tabular-nums">
          {current.summary} · {lineCount} سطر
        </p>

        <div className="overflow-hidden rounded-lg border border-slate-800 bg-slate-950">
          <pre
            dir="ltr"
            className="max-h-[68vh] overflow-auto p-5 font-mono text-xs leading-6 text-slate-100"
          >
            <code>{current.content}</code>
          </pre>
        </div>
      </section>
    </div>
  );
}
