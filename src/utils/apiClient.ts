import type { PublicVideoItem } from '../types';
import { isSafeHttpUrl } from './format';

// Keep the session token strictly in memory (never in localStorage or sessionStorage).
let sessionToken: string | null = null;
const unauthorizedListeners = new Set<() => void>();

export function setSessionToken(token: string | null): void {
  sessionToken = token && token.trim().length > 0 ? token.trim() : null;
}

export function getSessionToken(): string | null {
  return sessionToken;
}

export function subscribeUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (sessionToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${sessionToken}`);
  }
  const response = await fetch(input, { ...init, headers });
  if (response.status === 401) {
    sessionToken = null;
    for (const listener of unauthorizedListeners) {
      listener();
    }
  }
  return response;
}

export function isProxiedThumbnailUrl(value: string | undefined): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/api/thumb-proxy?') &&
    !value.startsWith('//') &&
    !value.includes('\\') &&
    !value.includes('\n') &&
    !value.includes('\r')
  );
}

/**
 * In privacy mode, only return the signed server-proxied thumbnail URL so
 * the user's browser never contacts external image hosts directly.
 */
export function resolveThumbnailSrc(
  item: Pick<PublicVideoItem, 'thumbnail' | 'proxyThumbnailUrl'>,
  privacyMode: boolean
): string | undefined {
  if (privacyMode) {
    return isProxiedThumbnailUrl(item.proxyThumbnailUrl) ? item.proxyThumbnailUrl : undefined;
  }
  if (isSafeHttpUrl(item.thumbnail)) return item.thumbnail;
  if (isProxiedThumbnailUrl(item.proxyThumbnailUrl)) return item.proxyThumbnailUrl;
  return undefined;
}
