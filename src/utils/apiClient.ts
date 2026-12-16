import type { PublicVideoItem } from '../types';
import { isSafeHttpUrl } from './format';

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
