import dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import path from 'node:path';

let initialized = false;
let envFileLoaded = false;

/**
 * Load `.env` from the application root once at startup.
 * Existing platform environment variables (AI Studio Secrets / Render Environment) take precedence.
 */
export function loadEnvFile(): void {
  if (initialized) return;
  initialized = true;
  const envPath = path.resolve(process.cwd(), '.env');
  if (existsSync(envPath)) {
    const result = dotenv.config({ path: envPath, override: false });
    envFileLoaded = !result.error;
  } else {
    envFileLoaded = false;
  }
}

export function isEnvFilePresent(): boolean {
  return envFileLoaded || existsSync(path.resolve(process.cwd(), '.env'));
}

function parseBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on') return true;
  if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') return false;
  return fallback;
}

export function getPrivacyModeDefault(): boolean {
  return parseBoolEnv('PRIVACY_MODE_DEFAULT', true);
}

export function getAllowDirectFallback(): boolean {
  return parseBoolEnv('ALLOW_DIRECT_FALLBACK', false);
}

export function getProxyAllowUnresolvedDns(): boolean {
  return parseBoolEnv('PROXY_ALLOW_UNRESOLVED_DNS', false);
}

export function getAccessCode(): string | null {
  const raw = process.env.APP_ACCESS_CODE?.trim() || '';
  if (!raw || raw.length < 4 || raw.startsWith('MY_')) return null;
  return raw;
}

export function getAllowedTelegramIds(): Set<number> {
  const raw = process.env.ALLOWED_TELEGRAM_IDS?.trim() || '';
  const ids = new Set<number>();
  if (!raw) return ids;
  for (const part of raw.split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (/^\d{3,20}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        ids.add(parsed);
      }
    }
  }
  return ids;
}

export function isTelegramUserAllowed(userId?: number): boolean {
  const allowed = getAllowedTelegramIds();
  if (allowed.size === 0) return true;
  if (!userId) return false;
  return allowed.has(userId);
}

// Ensure `.env` is read automatically whenever any server module imports config
loadEnvFile();
