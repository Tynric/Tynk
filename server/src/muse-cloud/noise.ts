/**
 * Pure Node.js Noise_XX_25519_AESGCM_SHA256 handshake and HTTP-over-Noise framing
 * for Meta Muse (muse.ai / Hatch).
 * Protocol details referenced from qybaihe/botark (MIT License).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { PbWriter, pbDecode, pbGet, utf8, type PbField } from './proto.js';

const PROTOCOL = 'Noise_XX_25519_AESGCM_SHA256';
const EMPTY = new Uint8Array(0);
const MAX_CHUNK = 65489;
const MAX_CHUNKS = 256;

export const MUSE_SERVICE = {
  daemon: 0,
  sentinel: 1,
  vault: 2,
  authd: 3,
  ssh_access: 4,
} as const;

export type MuseServiceName = keyof typeof MUSE_SERVICE;

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function hmac(key: Uint8Array, data: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac('sha256', key).update(data).digest());
}

function hkdf2(ck: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  const temp = hmac(ck, ikm);
  const o1 = hmac(temp, Uint8Array.of(1));
  const o2 = hmac(temp, concat(o1, Uint8Array.of(2)));
  return [o1, o2];
}

export interface X25519Pair {
  priv: KeyObject;
  pub: Uint8Array;
}

export function genX25519(): X25519Pair {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const jwk = publicKey.export({ format: 'jwk' });
  return { priv: privateKey, pub: new Uint8Array(Buffer.from(jwk.x as string, 'base64url')) };
}

function dh(priv: KeyObject, remotePub: Uint8Array): Uint8Array {
  const pub = createPublicKey({
    key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(remotePub).toString('base64url') },
    format: 'jwk',
  });
  return new Uint8Array(diffieHellman({ privateKey: priv, publicKey: pub }));
}

export class CipherState {
  private key: Uint8Array | null = null;
  private n = 0;
  private poisoned = false;

  constructor(key?: Uint8Array) {
    if (key) this.key = key;
  }

  private iv(): Buffer {
    if (this.n >= Number.MAX_SAFE_INTEGER) {
      this.poisoned = true;
      throw new Error('CipherState: nonce exhausted');
    }
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(BigInt(this.n++), 4);
    return iv;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.poisoned) throw new Error('CipherState: poisoned');
    if (!this.key) return plaintext;
    try {
      const c = createCipheriv('aes-256-gcm', this.key, this.iv());
      c.setAAD(ad);
      const body = Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
      return new Uint8Array(body);
    } catch (e) {
      this.poisoned = true;
      throw e;
    }
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.poisoned) throw new Error('CipherState: poisoned');
    if (!this.key) return ciphertext;
    try {
      if (ciphertext.length < 16) throw new Error('CipherState: ciphertext too short');
      const d = createDecipheriv('aes-256-gcm', this.key, this.iv());
      d.setAAD(ad);
      d.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
      return new Uint8Array(
        Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - 16)), d.final()]),
      );
    } catch (e) {
      this.poisoned = true;
      throw e;
    }
  }
}

class SymmetricState {
  private h: Uint8Array;
  private ck: Uint8Array;
  private cs = new CipherState();

  constructor() {
    const name = utf8.enc(PROTOCOL);
    const h = new Uint8Array(32);
    h.set(name);
    this.h = h;
    this.ck = new Uint8Array(h);
    this.mixHash(EMPTY);
  }

  mixHash(data: Uint8Array): void {
    this.h = new Uint8Array(createHash('sha256').update(concat(this.h, data)).digest());
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, k] = hkdf2(this.ck, ikm);
    this.ck = ck;
    this.cs = new CipherState(k);
  }

  encryptAndHash(p: Uint8Array): Uint8Array {
    const c = this.cs.encryptWithAd(this.h, p);
    this.mixHash(c);
    return c;
  }

  decryptAndHash(c: Uint8Array): Uint8Array {
    const p = this.cs.decryptWithAd(this.h, c);
    this.mixHash(c);
    return p;
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf2(this.ck, EMPTY);
    return [new CipherState(k1), new CipherState(k2)];
  }
}

/** Noise_XX Initiator: -> e ; <- e, ee, s, es ; -> s, se */
export class NoiseXXInitiator {
  private ss = new SymmetricState();
  private e: X25519Pair | null = null;
  private re: Uint8Array | null = null;
  private rs: Uint8Array | null = null;
  private phase = 1;

  writeMessage1(payload: Uint8Array): Uint8Array {
    if (this.phase !== 1) throw new Error('NoiseXX: writeMessage1 wrong phase');
    this.e = genX25519();
    this.ss.mixHash(this.e.pub);
    const c = this.ss.encryptAndHash(payload);
    this.phase = 2;
    return concat(this.e.pub, c);
  }

  readMessage2(msg: Uint8Array): Uint8Array {
    if (this.phase !== 2 || !this.e) throw new Error('NoiseXX: readMessage2 wrong phase');
    if (msg.length < 96) throw new Error(`NoiseXX: message 2 too short (${msg.length})`);
    this.re = msg.slice(0, 32);
    this.ss.mixHash(this.re);
    this.ss.mixKey(dh(this.e.priv, this.re));
    this.rs = this.ss.decryptAndHash(msg.subarray(32, 80));
    this.ss.mixKey(dh(this.e.priv, this.rs));
    const payload = this.ss.decryptAndHash(msg.subarray(80));
    this.phase = 3;
    return payload;
  }

  writeMessage3(payload: Uint8Array): Uint8Array {
    if (this.phase !== 3 || !this.re) throw new Error('NoiseXX: writeMessage3 wrong phase');
    const s = genX25519();
    const c1 = this.ss.encryptAndHash(s.pub);
    this.ss.mixKey(dh(s.priv, this.re));
    const c2 = this.ss.encryptAndHash(payload);
    this.phase = 4;
    return concat(c1, c2);
  }

  /** Returns [sendCipher, recvCipher]. */
  split(): [CipherState, CipherState] {
    if (this.phase !== 4) throw new Error('NoiseXX: split wrong phase');
    this.phase = 5;
    return this.ss.split();
  }
}

/** Noise_XX Responder (used for local protocol verification tests). */
export class NoiseXXResponder {
  private ss = new SymmetricState();
  private s = genX25519();
  private e: X25519Pair | null = null;
  private re: Uint8Array | null = null;
  private phase = 1;

  readMessage1(msg: Uint8Array): Uint8Array {
    if (this.phase !== 1) throw new Error('NoiseXXResponder: wrong phase');
    if (msg.length < 32) throw new Error('NoiseXXResponder: message 1 too short');
    this.re = msg.slice(0, 32);
    this.ss.mixHash(this.re);
    const payload = this.ss.decryptAndHash(msg.subarray(32));
    this.phase = 2;
    return payload;
  }

  writeMessage2(payload: Uint8Array): Uint8Array {
    if (this.phase !== 2 || !this.re) throw new Error('NoiseXXResponder: wrong phase');
    this.e = genX25519();
    this.ss.mixHash(this.e.pub);
    this.ss.mixKey(dh(this.e.priv, this.re));
    const encS = this.ss.encryptAndHash(this.s.pub);
    this.ss.mixKey(dh(this.s.priv, this.re));
    const encPayload = this.ss.encryptAndHash(payload);
    this.phase = 3;
    return concat(this.e.pub, encS, encPayload);
  }

  readMessage3(msg: Uint8Array): Uint8Array {
    if (this.phase !== 3 || !this.e) throw new Error('NoiseXXResponder: wrong phase');
    if (msg.length < 64) throw new Error('NoiseXXResponder: message 3 too short');
    const rs = this.ss.decryptAndHash(msg.subarray(0, 48));
    this.ss.mixKey(dh(this.e.priv, rs));
    const payload = this.ss.decryptAndHash(msg.subarray(48));
    this.phase = 4;
    return payload;
  }

  /** Returns [recvFromInitiator, sendToInitiator]. */
  split(): [CipherState, CipherState] {
    if (this.phase !== 4) throw new Error('NoiseXXResponder: split wrong phase');
    this.phase = 5;
    return this.ss.split();
  }
}

export interface MuseHttpRequest {
  service: MuseServiceName;
  verb: string;
  path: string;
  headers: Array<[string, string]>;
  body: Uint8Array;
}

export type MuseInboundFrame =
  | {
      kind: 'response';
      streamId: bigint;
      status: number;
      headers: Array<[string, string]>;
      body: Uint8Array;
      endBody: boolean;
    }
  | { kind: 'bodyChunk'; streamId: bigint; data: Uint8Array; endBody: boolean }
  | { kind: 'reset'; streamId: bigint; code: number; reason: string };

function encodeHeaders(w: PbWriter, field: number, headers: Array<[string, string]>): void {
  for (const [k, v] of headers) {
    w.bytes(field, new PbWriter().string(1, k).string(2, v).finish());
  }
}

function decodeHeaders(fields: PbField[], field: number): Array<[string, string]> {
  return fields
    .filter((f) => f.field === field && f.bytes)
    .map((f) => {
      const h = pbDecode(f.bytes!);
      return [utf8.dec(pbGet(h, 1)?.bytes ?? EMPTY), utf8.dec(pbGet(h, 2)?.bytes ?? EMPTY)] as [
        string,
        string,
      ];
    });
}

export class NoiseTransport {
  private nextStreamId = 1n;
  private dead = false;
  private assemblies = new Map<
    bigint,
    { total: number; chunks: Map<number, Uint8Array>; bytes: number; at: number }
  >();

  constructor(
    private readonly send: CipherState,
    private readonly recv: CipherState,
  ) {}

  isDead(): boolean {
    return this.dead;
  }

  private guard<T>(fn: () => T): T {
    if (this.dead) throw new Error('NoiseTransport: dead after prior failure');
    try {
      return fn();
    } catch (e) {
      this.dead = true;
      throw e;
    }
  }

  encryptRequest(req: MuseHttpRequest): { streamId: bigint; frames: Uint8Array[] } {
    if (req.body.length > MAX_CHUNK * MAX_CHUNKS) {
      throw new Error('NoiseTransport: payload too large');
    }
    const streamId = this.nextStreamId;
    const app = new PbWriter().string(1, req.verb).string(2, req.path);
    encodeHeaders(app, 3, req.headers);
    if (req.body.length) app.bytes(4, req.body);
    app.bool(5, true);
    const frame = new PbWriter().uint(1, streamId).bytes(2, app.finish()).finish();
    const frames = this.wrap(req.service, frame);
    this.nextStreamId++;
    return { streamId, frames };
  }

  encryptReset(service: MuseServiceName, streamId: bigint, reason = ''): Uint8Array[] {
    const reset = new PbWriter().uint(1, 1);
    if (reason) reset.string(2, reason);
    const frame = new PbWriter().uint(1, streamId).bytes(5, reset.finish()).finish();
    return this.wrap(service, frame);
  }

  private wrap(service: MuseServiceName, serviceFrame: Uint8Array): Uint8Array[] {
    const sr = new PbWriter();
    if (MUSE_SERVICE[service] !== 0) sr.uint(1, MUSE_SERVICE[service]);
    sr.bytes(2, serviceFrame);
    const payload = sr.finish();
    const total = Math.max(1, Math.ceil(payload.length / MAX_CHUNK));
    if (total > MAX_CHUNKS) throw new Error('NoiseTransport: payload exceeds chunk limit');
    return this.guard(() => {
      const chunkId = BigInt.asIntN(64, randomBytes(8).readBigUInt64LE());
      const out: Uint8Array[] = [];
      for (let i = 0; i < total; i++) {
        const part = payload.subarray(i * MAX_CHUNK, (i + 1) * MAX_CHUNK);
        const f = new PbWriter().uint(1, chunkId).uint(2, i).uint(3, total).bytes(4, part).finish();
        out.push(this.send.encryptWithAd(EMPTY, f));
      }
      return out;
    });
  }

  decrypt(msg: Uint8Array): MuseInboundFrame | null {
    return this.guard(() => {
      const plain = this.recv.decryptWithAd(EMPTY, msg);
      const nf = pbDecode(plain);
      const chunkId = BigInt.asIntN(64, pbGet(nf, 1)?.int ?? 0n);
      const index = Number(pbGet(nf, 2)?.int ?? 0n);
      const total = Number(pbGet(nf, 3)?.int ?? 1n);
      const payload = pbGet(nf, 4)?.bytes ?? EMPTY;
      if (total < 1 || total > MAX_CHUNKS || index < 0 || index >= total) {
        throw new Error('NoiseTransport: bad chunk header');
      }
      let whole: Uint8Array;
      if (total === 1) {
        whole = payload;
      } else {
        const now = Date.now();
        for (const [k, a] of this.assemblies) {
          if (now - a.at > 60_000) this.assemblies.delete(k);
        }
        let a = this.assemblies.get(chunkId);
        if (!a) {
          if (this.assemblies.size >= 16) throw new Error('NoiseTransport: too many pending assemblies');
          a = { total, chunks: new Map(), bytes: 0, at: now };
          this.assemblies.set(chunkId, a);
        }
        if (a.total !== total || a.chunks.has(index)) {
          throw new Error('NoiseTransport: inconsistent noise chunks');
        }
        a.bytes += payload.length;
        if (a.bytes > 0x1000000) throw new Error('NoiseTransport: assembly exceeded byte budget');
        a.chunks.set(index, new Uint8Array(payload));
        if (a.chunks.size < total) return null;
        this.assemblies.delete(chunkId);
        const parts = Array.from({ length: total }, (_, i) => a!.chunks.get(i)!);
        whole = concat(...parts);
      }

      const resp = pbGet(pbDecode(whole), 1)?.bytes;
      if (!resp || resp.length === 0) throw new Error('NoiseTransport: empty ServiceResponse');
      const sf = pbDecode(resp);
      const streamId = BigInt.asIntN(64, pbGet(sf, 1)?.int ?? 0n);

      const r = pbGet(sf, 3)?.bytes;
      if (r) {
        const f = pbDecode(r);
        return {
          kind: 'response',
          streamId,
          status: Number(pbGet(f, 1)?.int ?? 0n),
          headers: decodeHeaders(f, 2),
          body: new Uint8Array(pbGet(f, 3)?.bytes ?? EMPTY),
          endBody: (pbGet(f, 4)?.int ?? 0n) !== 0n,
        };
      }
      const bc = pbGet(sf, 4)?.bytes;
      if (bc) {
        const f = pbDecode(bc);
        return {
          kind: 'bodyChunk',
          streamId,
          data: new Uint8Array(pbGet(f, 1)?.bytes ?? EMPTY),
          endBody: (pbGet(f, 2)?.int ?? 0n) !== 0n,
        };
      }
      const rs = pbGet(sf, 5)?.bytes;
      if (rs) {
        const f = pbDecode(rs);
        return {
          kind: 'reset',
          streamId,
          code: Number(pbGet(f, 1)?.int ?? 0n),
          reason: utf8.dec(pbGet(f, 2)?.bytes ?? EMPTY),
        };
      }
      if (pbGet(sf, 2)) throw new Error('NoiseTransport: unexpected request frame from server');
      return null;
    });
  }
}

/** Helper to wrap a mock server ServiceFrame into an encrypted NoiseTransportFrame (for tests). */
export function encryptMockServerFrame(sendCipher: CipherState, serviceFrame: Uint8Array): Uint8Array {
  const sr = new PbWriter().bytes(1, serviceFrame).finish();
  const chunkId = BigInt.asIntN(64, randomBytes(8).readBigUInt64LE());
  const nf = new PbWriter().uint(1, chunkId).uint(2, 0).uint(3, 1).bytes(4, sr).finish();
  return sendCipher.encryptWithAd(EMPTY, nf);
}
