// Fleet manifests (fleet-updates.md §3.1, §7): shape checks, the layers a build consists of, Ed25519 signatures
// over manifestSigningBytes, and the hub's own signing key for the CI builds it mirrors.

import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  BizziError,
  PLATFORM_KEYS,
  blobHex,
  isBlobHash,
  manifestSigningBytes,
  type BlobRef,
  type Ed25519PublicJwk,
  type FleetSigningKey,
  type UpdateManifest,
} from '@bizzi/protocol';
import { generateKeyPair, type Ed25519PrivateJwk } from './crypto.ts';

const SHELL_KEYS = new Set<string>([...PLATFORM_KEYS, 'android']);
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,63}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const ASSET_FILE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;
const MAX_LAYER_BYTES = 8 * 1024 ** 3;

/** One layer of a build. `platform` for deps, node and shell layers. */
export interface ManifestBlob extends BlobRef {
  hex: string;
  layer: 'ui' | 'src' | 'deps' | 'node' | 'shell';
  platform?: string;
  /** Shell layers: the release asset name. */
  file?: string;
}

function bad(msg: string): never {
  throw new BizziError('bad_request', `invalid manifest: ${msg}`);
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad(`${what} must be an object`);
  return v as Record<string, unknown>;
}

function str(v: unknown, what: string, re?: RegExp): string {
  if (typeof v !== 'string' || !v || v.length > 512 || (re && !re.test(v))) bad(`${what} is missing or malformed`);
  return v;
}

function int(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) bad(`${what} must be a non-negative integer`);
  return v;
}

function blobRef(v: unknown, what: string): BlobRef {
  const o = obj(v, what);
  if (typeof o.hash !== 'string' || !isBlobHash(o.hash)) bad(`${what}.hash must be sha256:<64 hex>`);
  const size = int(o.size, `${what}.size`);
  if (size > MAX_LAYER_BYTES) bad(`${what} is too large`);
  return { hash: o.hash, size };
}

function platformMap(v: unknown, what: string, keys: ReadonlySet<string>): Record<string, BlobRef> {
  const o = obj(v, what);
  const out: Record<string, BlobRef> = {};
  for (const [k, ref] of Object.entries(o)) {
    if (!keys.has(k)) bad(`${what} has an unknown platform ${k}`);
    out[k] = blobRef(ref, `${what}.${k}`);
  }
  return out;
}

/** Check the shape of a manifest from the wire; throws bad_request. Returns it unchanged (unknown keys kept, as they are signed). */
export function validateManifest(v: unknown): UpdateManifest {
  const m = obj(v, 'manifest');
  if (m.format !== 1) bad('format must be 1');
  str(m.version, 'version', VERSION);
  str(m.commit, 'commit (a full sha)', COMMIT);
  const prov = obj(m.provenance, 'provenance');
  if (prov.source !== 'ci' && prov.source !== 'fast') bad("provenance.source must be 'ci' or 'fast'");
  str(prov.builtAt, 'provenance.builtAt');
  str(m.protocol, 'protocol');
  int(m.shellApi, 'shellApi');
  int(m.image, 'image');
  if (m.nativeApi !== undefined) int(m.nativeApi, 'nativeApi');
  const layers = obj(m.layers, 'layers');
  blobRef(layers.ui, 'layers.ui');
  const core = obj(layers.core, 'layers.core');
  blobRef(core.src, 'layers.core.src');
  platformMap(core.deps, 'layers.core.deps', new Set(PLATFORM_KEYS));
  str(core.lockHash, 'layers.core.lockHash');
  const node = obj(core.node, 'layers.core.node');
  str(node.version, 'layers.core.node.version', /^v?\d+\.\d+\.\d+$/);
  platformMap(node.dists, 'layers.core.node.dists', new Set(PLATFORM_KEYS));
  if (layers.shell !== undefined) {
    const shell = obj(layers.shell, 'layers.shell');
    for (const [k, ref] of Object.entries(shell)) {
      if (!SHELL_KEYS.has(k)) bad(`layers.shell has an unknown key ${k}`);
      blobRef(ref, `layers.shell.${k}`);
      str((ref as { file?: unknown }).file, `layers.shell.${k}.file`, ASSET_FILE);
    }
  }
  if (m.signature !== undefined) {
    const s = obj(m.signature, 'signature');
    str(s.keyId, 'signature.keyId');
    str(s.sig, 'signature.sig');
  }
  return v as UpdateManifest;
}

/** Every layer of a build, deduplicated by hash. */
export function manifestBlobs(m: UpdateManifest): ManifestBlob[] {
  const out = new Map<string, ManifestBlob>();
  const add = (ref: BlobRef, layer: ManifestBlob['layer'], platform?: string, file?: string) => {
    if (out.has(ref.hash)) return;
    const b: ManifestBlob = { hash: ref.hash, size: ref.size, hex: blobHex(ref.hash), layer };
    if (platform) b.platform = platform;
    if (file) b.file = file;
    out.set(ref.hash, b);
  };
  add(m.layers.ui, 'ui');
  add(m.layers.core.src, 'src');
  for (const [p, ref] of Object.entries(m.layers.core.deps)) add(ref, 'deps', p);
  for (const [p, ref] of Object.entries(m.layers.core.node.dists)) add(ref, 'node', p);
  for (const [p, ref] of Object.entries(m.layers.shell ?? {})) add(ref, 'shell', p, ref.file);
  return [...out.values()];
}

/** Ed25519 over manifestSigningBytes with `publicKey`; false on any malformed input. */
export function verifyManifest(m: UpdateManifest, publicKey: Ed25519PublicJwk): boolean {
  const sig = m.signature?.sig;
  if (typeof sig !== 'string') return false;
  try {
    const raw = Buffer.from(sig, 'base64url');
    if (raw.length !== 64) return false;
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey.x }, format: 'jwk' });
    return verify(null, manifestSigningBytes(m), key, raw);
  } catch {
    return false;
  }
}

export function signManifest(m: UpdateManifest, keyId: string, privateKey: Ed25519PrivateJwk): UpdateManifest {
  const { signature: _old, ...rest } = m;
  const unsigned = rest as UpdateManifest;
  const key = createPrivateKey({ key: { ...privateKey }, format: 'jwk' });
  const sig = sign(null, manifestSigningBytes(unsigned), key).toString('base64url');
  return { ...unsigned, signature: { keyId, sig } };
}

/** The hub's manifest signing key, kept in `file` (generated on first use, mode 0600). */
export interface HubSigningKey extends FleetSigningKey {
  privateKey: Ed25519PrivateJwk;
}

export function loadOrCreateHubKey(file: string, keyId: string): HubSigningKey {
  if (existsSync(file)) {
    const k = JSON.parse(readFileSync(file, 'utf8')) as Partial<HubSigningKey>;
    if (k.publicKey?.x && k.privateKey?.d) return { keyId, publicKey: k.publicKey, privateKey: k.privateKey };
    throw new Error(`${file} is not a valid hub signing key`);
  }
  const { publicKey, privateKey } = generateKeyPair();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ keyId, publicKey, privateKey }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return { keyId, publicKey, privateKey };
}
