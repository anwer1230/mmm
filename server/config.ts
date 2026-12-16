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

/**
 * When false (default), if all configured outbound proxies fail or are unreachable,
 * the server automatically falls back to its own direct connection (the user's device IP
 * remains hidden behind the server). Set PROXY_STRICT=true to hard-fail instead.
 */
export function getProxyStrict(): boolean {
  return parseBoolEnv('PROXY_STRICT', false);
}

// Ensure `.env` is read automatically whenever any server module imports config
loadEnvFile();
