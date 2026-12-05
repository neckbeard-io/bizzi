// Which identity signs the macOS app.
//
// macOS remembers privacy grants (folders, Photos, Accessibility, Screen Recording) against the
// app's designated requirement. With an ad-hoc signature that requirement is the build's exact
// hash, so every new build loses every grant. Signed with a certificate it becomes "identifier
// dev.bizzi.desktop and this certificate", which every later build signed with the same
// certificate matches. The certificate doesn't have to be trusted or paid for: a self-signed one
// works (`npm run signing:setup` makes it).
//
// Order: BIZZI_MAC_SIGN_IDENTITY (a SHA-1 hash or a name; `-` forces ad-hoc), then an identity
// named SIGNING_NAME in the keychain search list, then ad-hoc.

import { execFileSync } from 'node:child_process';

export const SIGNING_NAME = 'bizzi code signing';

export interface FoundIdentity {
  hash: string;
  name: string;
}

export interface SigningChoice {
  /** What `codesign --sign` gets: a SHA-1 hash, a name, or `-` for ad-hoc. */
  identity: string;
  /** For the build log. */
  label: string;
}

/** Parses `security find-identity -p codesigning` output, untrusted identities included. */
export function parseIdentities(out: string): FoundIdentity[] {
  const found: FoundIdentity[] = [];
  const seen = new Set<string>();
  for (const line of out.split('\n')) {
    const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.*)"/.exec(line);
    if (!m || seen.has(m[1]!.toUpperCase())) continue;
    seen.add(m[1]!.toUpperCase());
    found.push({ hash: m[1]!.toUpperCase(), name: m[2]! });
  }
  return found;
}

export function chooseSigning(envIdentity: string | undefined, found: FoundIdentity[]): SigningChoice {
  const wanted = envIdentity?.trim();
  if (wanted === '-') return { identity: '-', label: 'ad-hoc (BIZZI_MAC_SIGN_IDENTITY=-)' };
  if (wanted) return { identity: wanted, label: `${wanted} (BIZZI_MAC_SIGN_IDENTITY)` };
  const own = found.find((f) => f.name === SIGNING_NAME);
  if (own) return { identity: own.hash, label: `"${own.name}" ${own.hash}` };
  return { identity: '-', label: `ad-hoc (no "${SIGNING_NAME}" identity in the keychain; run npm run signing:setup)` };
}

export function findIdentities(): FoundIdentity[] {
  try {
    return parseIdentities(execFileSync('security', ['find-identity', '-p', 'codesigning'], { encoding: 'utf8' }));
  } catch {
    return [];
  }
}
