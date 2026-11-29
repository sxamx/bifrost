/**
 * Validates external URLs coming from provider manifests, benchmark metadata,
 * or remote responses before rendering them in anchor `href` attributes.
 * Only permits explicit `http:` and `https:` URLs with a non-empty hostname.
 */
export function safeExternalHref(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Reject control characters or whitespace inside raw URL strings
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return null;
    }
  }

  // Reject protocol-relative URLs (e.g. //evil.example)
  if (trimmed.startsWith('//')) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (!parsed.hostname || parsed.hostname.trim().length === 0) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}
