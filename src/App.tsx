import { useEffect, useState } from 'react';
import { ExternalLink, Menu, X } from 'lucide-react';
import { AccessGate } from './components/AccessGate';
import { AuditView } from './components/AuditView';
import { BotSetupView } from './components/BotSetupView';
import { BrowserWorkspace } from './components/BrowserWorkspace';
import { FixedCodeView } from './components/FixedCodeView';
import { WatchMiniApp } from './components/WatchMiniApp';
import type { AuthStatus, NavTab } from './types';
import { setSessionToken, subscribeUnauthorized } from './utils/apiClient';

const PRIVACY_PREF_KEY = 'anwer_media_privacy_mode_v1';

const NAV_ITEMS: Array<{ id: NavTab; label: string }> = [
  { id: 'browser', label: 'المتصفح والمشغل' },
  { id: 'audit', label: 'تقييم الكود' },
  { id: 'code', label: 'الكود المصحح' },
  { id: 'setup', label: 'إعداد البوت' },
];

function readSavedPrivacyPref(): boolean | null {
  try {
    const raw = localStorage.getItem(PRIVACY_PREF_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

export default function App() {
  const isWatchRoute = window.location.pathname === '/watch';
  const [activeTab, setActiveTab] = useState<NavTab>('browser');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [authReady, setAuthReady] = useState(false);
  const [requiresAuth, setRequiresAuth] = useState(false);
  const [authenticated, setAuthenticated] = useState(true);
  const [checkingTelegram, setCheckingTelegram] = useState(false);

  const [privacyMode, setPrivacyMode] = useState<boolean>(() => readSavedPrivacyPref() ?? true);
  const [allowDirectFallback, setAllowDirectFallback] = useState(false);
  const [proxyConfigured, setProxyConfigured] = useState(false);

  useEffect(() => {
    const unsubscribe = subscribeUnauthorized(() => {
      setRequiresAuth(true);
      setAuthenticated(false);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    let cancelled = false;

    const bootstrapAuth = async () => {
      try {
        const res = await fetch('/api/auth/status');
        const data = (await res.json().catch(() => null)) as AuthStatus | null;
        if (cancelled) return;

        if (res.ok && data) {
          setRequiresAuth(Boolean(data.requiresAuth));
          setAllowDirectFallback(Boolean(data.privacy?.allowDirectFallback));
          setProxyConfigured(Boolean(data.privacy?.proxyConfigured));
          if (readSavedPrivacyPref() === null && typeof data.privacy?.defaultEnabled === 'boolean') {
            setPrivacyMode(data.privacy.defaultEnabled);
          }

          if (data.requiresAuth && !data.authenticated) {
            setAuthenticated(false);
            const initData = window.Telegram?.WebApp?.initData?.trim();
            if (initData) {
              setCheckingTelegram(true);
              setAuthReady(true);
              try {
                const tgRes = await fetch('/api/auth/telegram', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ initData }),
                });
                const tgData = (await tgRes.json().catch(() => null)) as { token?: string } | null;
                if (!cancelled && tgRes.ok && tgData?.token) {
                  setSessionToken(tgData.token);
                  setAuthenticated(true);
                }
              } catch {
                // Fall back to access code form
              } finally {
                if (!cancelled) setCheckingTelegram(false);
              }
              return;
            }
          } else {
            setAuthenticated(true);
          }
        }
      } catch {
        // Keep shell responsive; protected calls will still trigger 401 gate if locked
      } finally {
        if (!cancelled) setAuthReady(true);
      }
    };

    void bootstrapAuth();
    return () => {
      cancelled = true;
    };
  }, []);

  const togglePrivacyMode = () => {
    setPrivacyMode((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(PRIVACY_PREF_KEY, String(next));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
  };

  if (!authReady) {
    return <div className={isWatchRoute ? 'min-h-screen bg-[#0B0F14]' : 'min-h-screen bg-slate-50'} />;
  }

  if (requiresAuth && !authenticated) {
    return (
      <AccessGate
        dark={isWatchRoute}
        checkingTelegram={checkingTelegram}
        onAuthenticated={() => setAuthenticated(true)}
      />
    );
  }

  if (isWatchRoute) {
    return (
      <WatchMiniApp
        privacyMode={privacyMode}
        allowDirectFallback={allowDirectFallback}
      />
    );
  }

  const selectTab = (tab: NavTab) => {
    setActiveTab(tab);
    setMobileMenuOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
      {/* Strict single-row 3-zone top bar */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-8 px-4 sm:px-6 lg:px-8">
          {/* Zone 1: Single-element brand wordmark */}
          <button
            type="button"
            onClick={() => selectTab('browser')}
            className="shrink-0 text-base font-bold tracking-tight text-slate-950 whitespace-nowrap"
          >
            أنور ميديا
          </button>

          {/* Zone 2: 4 clean single-line text nav links */}
          <nav aria-label="التنقل الرئيسي" className="hidden items-center gap-6 md:flex">
            {NAV_ITEMS.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => selectTab(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`relative flex h-14 shrink-0 items-center text-sm font-medium whitespace-nowrap transition-colors ${
                    isActive ? 'text-sky-700' : 'text-slate-600 hover:text-slate-950'
                  }`}
                >
                  {item.label}
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute right-0 bottom-0 left-0 h-0.5 bg-sky-700"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Single primary action (plus mobile menu toggle below md) */}
          <div className="flex shrink-0 items-center gap-2">
            <a
              href="https://t.me/Downloadanwer_bot"
              target="_blank"
              rel="noopener noreferrer"
              className="hidden h-9 shrink-0 items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 text-xs font-semibold text-white whitespace-nowrap transition-colors hover:bg-slate-800 sm:inline-flex"
            >
              <span>فتح البوت</span>
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-label={mobileMenuOpen ? 'إغلاق القائمة' : 'فتح القائمة'}
              aria-expanded={mobileMenuOpen}
              className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-slate-700 hover:bg-slate-100 md:hidden"
            >
              {mobileMenuOpen ? (
                <X className="h-5 w-5" aria-hidden="true" />
              ) : (
                <Menu className="h-5 w-5" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {/* Mobile navigation drawer */}
        {mobileMenuOpen && (
          <nav
            aria-label="قائمة الجوال"
            className="border-t border-slate-200 bg-white px-4 py-2 md:hidden"
          >
            <div className="divide-y divide-slate-100">
              {NAV_ITEMS.map((item) => {
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => selectTab(item.id)}
                    className={`flex min-h-[44px] w-full items-center justify-between text-right text-sm font-medium ${
                      isActive ? 'text-sky-700' : 'text-slate-700'
                    }`}
                  >
                    <span>{item.label}</span>
                  </button>
                );
              })}
              <a
                href="https://t.me/Downloadanwer_bot"
                target="_blank"
                rel="noopener noreferrer"
                className="flex min-h-[44px] w-full items-center justify-between text-sm font-semibold text-slate-900 sm:hidden"
              >
                <span>فتح البوت في تيليجرام</span>
                <ExternalLink className="h-4 w-4 text-slate-500" aria-hidden="true" />
              </a>
            </div>
          </nav>
        )}
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 lg:px-8 lg:py-10">
        {activeTab === 'browser' && (
          <BrowserWorkspace
            privacyMode={privacyMode}
            allowDirectFallback={allowDirectFallback}
            proxyConfigured={proxyConfigured}
            onTogglePrivacyMode={togglePrivacyMode}
          />
        )}
        {activeTab === 'audit' && <AuditView />}
        {activeTab === 'code' && <FixedCodeView />}
        {activeTab === 'setup' && <BotSetupView />}
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-4 py-4 text-xs text-slate-500 sm:flex-row sm:px-6 lg:px-8">
          <span>أنور ميديا · متصفح ومحمل فيديو متوافق مع تيليجرام</span>
          <a
            href="https://t.me/Downloadanwer_bot"
            target="_blank"
            rel="noopener noreferrer"
            dir="ltr"
            className="font-mono hover:text-slate-900"
          >
            t.me/Downloadanwer_bot
          </a>
        </div>
      </footer>
    </div>
  );
}
