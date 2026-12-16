import { useState } from 'react';
import type { FormEvent } from 'react';
import { AlertCircle, Loader2, Lock } from 'lucide-react';
import { setSessionToken } from '../utils/apiClient';

interface AccessGateProps {
  dark?: boolean;
  checkingTelegram?: boolean;
  onAuthenticated: () => void;
}

export function AccessGate({
  dark = false,
  checkingTelegram = false,
  onAuthenticated,
}: AccessGateProps) {
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = code.trim();
    if (!trimmed) {
      setError('يرجى إدخال رمز الدخول.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: trimmed }),
      });
      const data = (await res.json().catch(() => null)) as { token?: string; error?: string } | null;
      if (!res.ok || !data?.token) {
        throw new Error(data?.error || 'رمز الدخول غير صحيح.');
      }
      setSessionToken(data.token);
      setCode('');
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر التحقق من رمز الدخول.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className={`flex min-h-screen items-center justify-center px-4 py-12 ${
        dark ? 'bg-[#0B0F14] text-slate-100' : 'bg-slate-50 text-slate-900'
      }`}
    >
      <div
        className={`w-full max-w-sm rounded-lg border p-6 ${
          dark ? 'border-slate-800 bg-slate-900' : 'border-slate-200 bg-white'
        }`}
      >
        <div className="flex items-center gap-2.5">
          <Lock
            className={`h-5 w-5 shrink-0 ${dark ? 'text-sky-400' : 'text-sky-700'}`}
            aria-hidden="true"
          />
          <h1 className="text-lg font-bold tracking-tight">أنور ميديا</h1>
        </div>

        <p className={`mt-2 text-xs leading-relaxed sm:text-sm ${dark ? 'text-slate-400' : 'text-slate-600'}`}>
          هذه النسخة محمية برمز دخول خاص مُعيَّن في إعدادات الخادم (<bdi dir="ltr" className="font-mono text-xs">APP_ACCESS_CODE</bdi>). أدخل الرمز للمتابعة.
        </p>

        {checkingTelegram ? (
          <div className="mt-6 flex items-center justify-center gap-2.5 py-4 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-sky-400" aria-hidden="true" />
            <span>جاري التحقق من جلسة تيليجرام…</span>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-5 space-y-4">
            <div>
              <label
                htmlFor="app-access-code"
                className={`mb-1.5 block text-xs font-medium ${dark ? 'text-slate-300' : 'text-slate-700'}`}
              >
                رمز الدخول
              </label>
              <input
                id="app-access-code"
                type="password"
                dir="ltr"
                autoComplete="current-password"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="••••••••"
                className={`h-11 w-full rounded-lg border px-3.5 text-sm focus:outline-none ${
                  dark
                    ? 'border-slate-700 bg-slate-950 text-white placeholder:text-slate-500 focus:border-sky-500'
                    : 'border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 focus:border-sky-600'
                }`}
              />
            </div>

            {error && (
              <div
                role="alert"
                className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
                  dark
                    ? 'border-red-900/80 bg-red-950/60 text-red-200'
                    : 'border-red-200 bg-red-50 text-red-800'
                }`}
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className={`inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg text-sm font-semibold text-white transition-colors disabled:opacity-60 ${
                dark ? 'bg-sky-600 hover:bg-sky-500' : 'bg-sky-700 hover:bg-sky-800'
              }`}
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  جاري التحقق…
                </>
              ) : (
                'دخول'
              )}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
