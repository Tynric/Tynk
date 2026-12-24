/**
 * Safe JSON parsing helper so non-JSON server/proxy error responses never surface raw SyntaxErrors in UI banners.
 */
export async function parseJsonSafe<T = Record<string, unknown>>(res: Response): Promise<T | null> {
  const raw = await res.text().catch(() => '');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function extractErrorMessage(
  data: unknown,
  fallback: string,
  status?: number,
): string {
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error.trim();
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message.trim();
  }
  return status ? `${fallback} (HTTP ${status})` : fallback;
}
