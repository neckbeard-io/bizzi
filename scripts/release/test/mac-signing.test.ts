import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SIGNING_NAME, chooseSigning, parseIdentities } from '../mac-signing.ts';

const OUT = `
Policy: Code Signing
  Matching identities
  1) 9622637462227E706A63E31CA41EEE411D73DE19 "bizzi code signing" (CSSMERR_TP_NOT_TRUSTED)
  2) 1111111111111111111111111111111111111111 "Apple Development: someone (ABC)"
     2 identities found

  Valid identities only
  1) 1111111111111111111111111111111111111111 "Apple Development: someone (ABC)"
     1 valid identities found
`;

test('parses identities, untrusted ones included, once each', () => {
  assert.deepEqual(parseIdentities(OUT), [
    { hash: '9622637462227E706A63E31CA41EEE411D73DE19', name: SIGNING_NAME },
    { hash: '1111111111111111111111111111111111111111', name: 'Apple Development: someone (ABC)' },
  ]);
  assert.deepEqual(parseIdentities('  0 identities found\n'), []);
});

test('signs with the bizzi identity by hash when the keychain has it', () => {
  assert.equal(chooseSigning(undefined, parseIdentities(OUT)).identity, '9622637462227E706A63E31CA41EEE411D73DE19');
});

test('falls back to ad-hoc without it', () => {
  const c = chooseSigning(undefined, parseIdentities(OUT).filter((f) => f.name !== SIGNING_NAME));
  assert.equal(c.identity, '-');
  assert.match(c.label, /ad-hoc/);
});

test('BIZZI_MAC_SIGN_IDENTITY wins, and - forces ad-hoc', () => {
  assert.equal(chooseSigning('ABC', parseIdentities(OUT)).identity, 'ABC');
  assert.equal(chooseSigning('-', parseIdentities(OUT)).identity, '-');
  assert.equal(chooseSigning('  ', parseIdentities(OUT)).identity, '9622637462227E706A63E31CA41EEE411D73DE19');
});
