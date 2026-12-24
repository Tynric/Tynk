import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface DataDirLockInfo {
  pid: number;
  port?: number;
  dataDir: string;
  role: 'hub' | 'maintenance';
  startedAt: number;
  token?: string;
}

export class DataDirLockedError extends Error {
  readonly code = 'DATA_DIR_LOCKED';
  constructor(readonly holder: Partial<DataDirLockInfo>) {
    super(
      `Data directory is already locked by running ${holder.role ?? 'process'} (pid=${holder.pid ?? 'unknown'}, port=${holder.port ?? 'unknown'})`,
    );
    this.name = 'DataDirLockedError';
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function readDataDirLock(dataDir: string): DataDirLockInfo | null {
  try {
    const realDir = fs.existsSync(dataDir) ? fs.realpathSync(dataDir) : path.resolve(dataDir);
    const lockPath = path.join(realDir, 'hub.lock.json');
    if (!fs.existsSync(lockPath)) return null;
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<DataDirLockInfo>;
    if (!raw || typeof raw.pid !== 'number') return null;
    return {
      pid: raw.pid,
      port: typeof raw.port === 'number' ? raw.port : undefined,
      dataDir: typeof raw.dataDir === 'string' ? raw.dataDir : realDir,
      role: raw.role === 'maintenance' ? 'maintenance' : 'hub',
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
      token: typeof raw.token === 'string' ? raw.token : undefined,
    };
  } catch {
    return null;
  }
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function acquireDataDirLock(options: {
  dataDir: string;
  port?: number;
  role: 'hub' | 'maintenance';
  _testHookBeforeReclaim?: () => void;
}): { lockPath: string; dataDir: string; release: () => void } {
  fs.mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const realDir = fs.realpathSync(options.dataDir);
  const lockPath = path.join(realDir, 'hub.lock.json');
  const reclaimDir = path.join(realDir, '.hub.lock.reclaim');
  const token = crypto.randomUUID();
  const payload: DataDirLockInfo = {
    pid: process.pid,
    port: options.port,
    dataDir: realDir,
    role: options.role,
    startedAt: Date.now(),
    token,
  };

  // Write the complete payload to a private temp file first, then atomically link(2) to lockPath.
  // This eliminates any empty-file or partial-JSON read window for racing processes.
  const tmpPath = path.join(realDir, `.hub.lock.tmp.${process.pid}.${token}`);
  fs.writeFileSync(tmpPath, JSON.stringify(payload), { flag: 'wx', mode: 0o600, flush: true });

  const makeHandle = () => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        if (!fs.existsSync(lockPath)) return;
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<DataDirLockInfo>;
        if (cur.pid === process.pid && cur.token === token) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch {
        // ignore
      }
    };
    process.once('exit', release);
    return { lockPath, dataDir: realDir, release };
  };

  try {
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        fs.linkSync(tmpPath, lockPath);
        return makeHandle();
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;

        const existing = readDataDirLock(realDir);
        if (existing && existing.pid !== process.pid && isPidAlive(existing.pid)) {
          throw new DataDirLockedError(existing);
        }
        if (existing && existing.pid === process.pid) {
          return { lockPath, dataDir: realDir, release: () => {} };
        }

        // Optional adversarial timing hook for concurrency tests
        options._testHookBeforeReclaim?.();

        // Guard stale-lock reclamation with an atomic POSIX directory mutex so two racing processes
        // can NEVER unlink each other's freshly acquired lock (eliminates TOCTOU).
        let gotReclaimMutex = false;
        try {
          fs.mkdirSync(reclaimDir, { mode: 0o700 });
          gotReclaimMutex = true;
        } catch (mkdirErr) {
          if ((mkdirErr as NodeJS.ErrnoException)?.code !== 'EEXIST') throw mkdirErr;
          try {
            const st = fs.statSync(reclaimDir);
            if (Date.now() - st.mtimeMs > 5_000) {
              fs.rmSync(reclaimDir, { recursive: true, force: true });
            }
          } catch {
            // already removed by peer
          }
          sleepSync(15);
          continue;
        }

        if (gotReclaimMutex) {
          try {
            // Re-read lockPath INSIDE the reclaim mutex before touching anything!
            const current = readDataDirLock(realDir);
            if (current && current.pid !== process.pid && isPidAlive(current.pid)) {
              throw new DataDirLockedError(current);
            }
            if (current && current.pid === process.pid) {
              return { lockPath, dataDir: realDir, release: () => {} };
            }
            // Verified still stale/missing inside exclusive mutex -> swap atomically while holding mutex.
            fs.rmSync(lockPath, { force: true });
            fs.linkSync(tmpPath, lockPath);
            return makeHandle();
          } finally {
            try {
              fs.rmSync(reclaimDir, { recursive: true, force: true });
            } catch {
              // ignore
            }
          }
        }
      }
    }
    throw new DataDirLockedError(readDataDirLock(realDir) ?? { dataDir: realDir });
  } finally {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
  }
}
