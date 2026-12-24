import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { safeTokenEqual } from '../security.js';

export interface ActiveProxyBridge {
  /** Local or upstream HTTP proxy URL applied to HTTPS_PROXY/HTTP_PROXY. */
  effectiveHttpProxy: string | null;
  /** Redacted human-readable description safe for logs (no passwords). */
  displayLabel: string;
  close: () => Promise<void>;
}

interface Socks5Config {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

function redactProxyUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = '***';
      u.password = '***';
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return '<invalid-proxy-url>';
  }
}

function parseSocks5Url(raw: string): Socks5Config {
  const u = new URL(raw);
  const host = u.hostname;
  const port = Number(u.port || 1080);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SOCKS5 proxy URL: ${redactProxyUrl(raw)}`);
  }
  return {
    host,
    port,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
  };
}

class SocketByteReader {
  private buf: Buffer = Buffer.alloc(0);
  private pending: {
    count: number;
    resolve: (b: Buffer) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private closedErr: Error | null = null;

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  private onData = (chunk: Buffer) => {
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk;
    this.flush();
  };

  private onError = (err: Error) => {
    this.closedErr = err;
    this.failPending(err);
  };

  private onClose = () => {
    const err = this.closedErr ?? new Error('SOCKS5 upstream closed during handshake');
    this.closedErr = err;
    this.failPending(err);
  };

  private failPending(err: Error) {
    if (!this.pending) return;
    const p = this.pending;
    this.pending = null;
    clearTimeout(p.timer);
    p.reject(err);
  }

  private flush() {
    if (!this.pending || this.buf.length < this.pending.count) return;
    const p = this.pending;
    this.pending = null;
    clearTimeout(p.timer);
    const out = this.buf.subarray(0, p.count);
    this.buf = this.buf.subarray(p.count);
    p.resolve(out);
  }

  readExact(count: number, timeoutMs = 15_000): Promise<Buffer> {
    if (this.buf.length >= count) {
      const out = this.buf.subarray(0, count);
      this.buf = this.buf.subarray(count);
      return Promise.resolve(out);
    }
    if (this.closedErr) return Promise.reject(this.closedErr);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error('SOCKS5 handshake timed out'));
      }, timeoutMs);
      this.pending = { count, resolve, reject, timer };
    });
  }

  detach(): Buffer {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    const leftover = this.buf;
    this.buf = Buffer.alloc(0);
    return leftover;
  }
}

async function openSocks5Tunnel(
  cfg: Socks5Config,
  targetHost: string,
  targetPort: number,
  connectTimeoutMs = 15_000,
): Promise<{ upstream: net.Socket; leftover: Buffer }> {
  const upstream = net.createConnection({ host: cfg.host, port: cfg.port });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      upstream.off('connect', onConnect);
      upstream.off('error', onErr);
      upstream.destroy();
      reject(new Error(`SOCKS5 connect timed out after ${connectTimeoutMs}ms`));
    }, connectTimeoutMs);
    timer.unref();
    const onConnect = () => {
      clearTimeout(timer);
      upstream.off('error', onErr);
      resolve();
    };
    const onErr = (err: Error) => {
      clearTimeout(timer);
      upstream.off('connect', onConnect);
      reject(err);
    };
    upstream.once('connect', onConnect);
    upstream.once('error', onErr);
  });

  const reader = new SocketByteReader(upstream);
  try {
    const hasAuth = Boolean(cfg.username || cfg.password);
    // Greeting: VER=5, NMETHODS, METHODS (0x00 no-auth, 0x02 user/pass)
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    upstream.write(greeting);
    const methodSel = await reader.readExact(2);
    if (methodSel[0] !== 0x05) {
      throw new Error(`SOCKS5 invalid greeting version: ${methodSel[0]}`);
    }
    const chosenMethod = methodSel[1];
    if (chosenMethod === 0x02) {
      const userBuf = Buffer.from(cfg.username || '', 'utf8');
      const passBuf = Buffer.from(cfg.password || '', 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error('SOCKS5 credentials exceed 255 bytes');
      }
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      upstream.write(authReq);
      const authResp = await reader.readExact(2);
      if (authResp[1] !== 0x00) {
        throw new Error(`SOCKS5 username/password authentication failed (status=${authResp[1]})`);
      }
    } else if (chosenMethod !== 0x00) {
      throw new Error(`SOCKS5 no acceptable auth method (server returned ${chosenMethod})`);
    }

    // CONNECT request using ATYP=0x03 (domain name) so DNS resolves remotely on the proxy side.
    let addrPart: Buffer;
    const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(targetHost);
    if (ipv4Match) {
      addrPart = Buffer.from([
        0x01,
        Number(ipv4Match[1]),
        Number(ipv4Match[2]),
        Number(ipv4Match[3]),
        Number(ipv4Match[4]),
      ]);
    } else {
      const hostBuf = Buffer.from(targetHost, 'utf8');
      if (hostBuf.length > 255) throw new Error('Target hostname too long for SOCKS5');
      addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    upstream.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));

    const replyHead = await reader.readExact(4);
    if (replyHead[0] !== 0x05 || replyHead[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed (reply code=${replyHead[1]})`);
    }
    const atyp = replyHead[3];
    if (atyp === 0x01) {
      await reader.readExact(4 + 2);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact(lenBuf[0]! + 2);
    } else if (atyp === 0x04) {
      await reader.readExact(16 + 2);
    } else {
      throw new Error(`SOCKS5 unsupported bind ATYP=${atyp}`);
    }

    const leftover = reader.detach();
    return { upstream, leftover };
  } catch (err) {
    reader.detach();
    upstream.destroy();
    throw err;
  }
}

function parseAuthority(authority: string): { host: string; port: number } {
  if (authority.startsWith('[')) {
    const endBracket = authority.indexOf(']');
    if (endBracket < 0) throw new Error(`Invalid CONNECT authority: ${authority}`);
    const host = authority.slice(1, endBracket);
    const port = Number(authority.slice(endBracket + 2) || 443);
    return { host, port };
  }
  const idx = authority.lastIndexOf(':');
  if (idx <= 0) return { host: authority, port: 443 };
  return { host: authority.slice(0, idx), port: Number(authority.slice(idx + 1)) || 443 };
}

/**
 * Start a loopback HTTP-CONNECT-to-SOCKS5 bridge listening only on 127.0.0.1.
 */
export async function startLocalSocks5HttpBridge(socks5Url: string): Promise<ActiveProxyBridge> {
  const cfg = parseSocks5Url(socks5Url);
  const bridgeUser = 'tynk';
  const bridgePass = crypto.randomBytes(18).toString('hex');
  const expectedProxyAuth = `Basic ${Buffer.from(`${bridgeUser}:${bridgePass}`, 'utf8').toString('base64')}`;
  const activeSockets = new Set<{ destroy: () => void; once: (ev: 'close', cb: () => void) => unknown }>();

  const trackSocket = (sock: { destroy: () => void; once: (ev: 'close', cb: () => void) => unknown }) => {
    activeSockets.add(sock);
    sock.once('close', () => activeSockets.delete(sock));
  };

  const isAuthorizedProxyReq = (req: http.IncomingMessage): boolean => {
    const header = typeof req.headers['proxy-authorization'] === 'string' ? req.headers['proxy-authorization'].trim() : '';
    return safeTokenEqual(header, expectedProxyAuth);
  };

  const server = http.createServer((req, res) => {
    if (!isAuthorizedProxyReq(req)) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="TynkBridge"' }).end('Proxy Authentication Required');
      return;
    }
    // Plain HTTP forwarding through SOCKS5 (rare; HTTPS/WSS use CONNECT).
    if (!req.url) {
      res.writeHead(400).end('Bad Request');
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(req.url);
    } catch {
      res.writeHead(400).end('Invalid URL');
      return;
    }
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    let clientClosed = false;
    const onClientEarlyClose = () => {
      clientClosed = true;
    };
    res.socket?.once('close', onClientEarlyClose);
    res.socket?.on('error', () => {
      clientClosed = true;
    });

    void openSocks5Tunnel(cfg, parsed.hostname, port)
      .then(({ upstream, leftover }) => {
        res.socket?.off('close', onClientEarlyClose);
        if (clientClosed || !res.socket || res.socket.destroyed) {
          upstream.destroy();
          return;
        }
        trackSocket(upstream);
        const headers = { ...req.headers };
        delete headers['proxy-connection'];
        delete headers['proxy-authorization'];
        const rawPath = `${parsed.pathname}${parsed.search}`;
        const headerLines = Object.entries(headers)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
        upstream.write(`${req.method || 'GET'} ${rawPath} HTTP/1.1\r\n${headerLines.join('\r\n')}\r\n\r\n`);
        if (leftover.length > 0) res.socket.write(leftover);
        req.pipe(upstream);
        upstream.pipe(res.socket);
        upstream.on('error', () => res.socket?.destroy());
        res.socket.on('error', () => upstream.destroy());
      })
      .catch((err) => {
        res.socket?.off('close', onClientEarlyClose);
        if (!res.writableEnded && !clientClosed) {
          res.writeHead(502).end(`SOCKS5 bridge error: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
  });

  server.on('connect', (req, clientSocket, head) => {
    trackSocket(clientSocket);
    let clientClosed = false;
    clientSocket.on('error', () => {
      clientClosed = true;
    });
    clientSocket.once('close', () => {
      clientClosed = true;
    });

    if (!isAuthorizedProxyReq(req)) {
      try {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="TynkBridge"\r\n\r\n');
      } catch {
        // ignore
      }
      clientSocket.destroy();
      return;
    }

    const authority = String(req.url || '');
    let host: string;
    let port: number;
    try {
      ({ host, port } = parseAuthority(authority));
    } catch {
      try {
        clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      } catch {
        // ignore
      }
      clientSocket.destroy();
      return;
    }

    void openSocks5Tunnel(cfg, host, port)
      .then(({ upstream, leftover }) => {
        if (clientClosed || clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        trackSocket(upstream);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) upstream.write(head);
        if (leftover.length > 0) clientSocket.write(leftover);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
      })
      .catch((err) => {
        if (!clientClosed && !clientSocket.destroyed) {
          try {
            clientSocket.write(
              `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\n\r\n${err instanceof Error ? err.message : String(err)}`,
            );
          } catch {
            // ignore
          }
          clientSocket.destroy();
        }
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind local SOCKS5 HTTP bridge');
  }
  const localHttpProxy = `http://${bridgeUser}:${bridgePass}@127.0.0.1:${addr.port}`;
  const displayHttpProxy = `http://127.0.0.1:${addr.port}`;
  return {
    effectiveHttpProxy: localHttpProxy,
    displayLabel: `${displayHttpProxy} -> ${redactProxyUrl(socks5Url)}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of activeSockets) {
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }
        activeSockets.clear();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * Configure HTTPS_PROXY / HTTP_PROXY for the current Node process from MUSE_PROXY or existing env.
 * Accepts http://, https://, socks5://, socks5h:// (with optional user:pass).
 */
export async function setupProxyForDaemon(rawProxy?: string): Promise<ActiveProxyBridge> {
  const trimmed = (rawProxy || '').trim();
  if (!trimmed) {
    return {
      effectiveHttpProxy: null,
      displayLabel: 'direct (no proxy)',
      close: async () => {},
    };
  }
  if (/^socks5h?:\/\//i.test(trimmed)) {
    const bridge = await startLocalSocks5HttpBridge(trimmed);
    process.env.HTTPS_PROXY = bridge.effectiveHttpProxy!;
    process.env.HTTP_PROXY = bridge.effectiveHttpProxy!;
    return bridge;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    process.env.HTTPS_PROXY = trimmed;
    process.env.HTTP_PROXY = trimmed;
    return {
      effectiveHttpProxy: trimmed,
      displayLabel: redactProxyUrl(trimmed),
      close: async () => {},
    };
  }
  throw new Error(
    `Unsupported MUSE_PROXY scheme (${redactProxyUrl(trimmed)}). Use http://, https://, socks5://, or socks5h://`,
  );
}
