import path from 'node:path';

/**
 * Resolve the active Tynk data directory, honoring TYNK_DATA_DIR when set
 * (e.g. packaged Windows/macOS clients, tests, or custom deployments) and
 * falling back to ../data relative to the server working directory.
 */
export function resolveDataDir(): string {
  const configured = process.env.TYNK_DATA_DIR?.trim();
  return configured ? path.resolve(configured) : path.resolve(process.cwd(), '../data');
}

export function resolveDataPath(...segments: string[]): string {
  return path.join(resolveDataDir(), ...segments);
}
