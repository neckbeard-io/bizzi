// Makes the self-signed "bizzi code signing" certificate that macOS builds sign with, so macOS
// privacy grants carry over from one build to the next (scripts/release/mac-signing.ts).
//
//   npm run signing:setup               create it in the login keychain, unless it's already there
//   npm run signing:setup -- --github   also store it as the repo secrets the release workflow
//                                       signs with (MACOS_SIGNING_P12, MACOS_SIGNING_P12_PASSWORD)
//
// The private key only ever lands in a 0700 temp folder, which is removed before the script ends.
// --github works only when the certificate is created in the same run, since the key can't be read
// back out of the keychain without a prompt. Making a new certificate resets every grant once.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { SIGNING_NAME, findIdentities } from './release/mac-signing.ts';

const { values } = parseArgs({ options: { github: { type: 'boolean' } } });
const log = (msg: string) => process.stderr.write(`signing-setup: ${msg}\n`);
const die = (msg: string): never => {
  log(msg);
  process.exit(1);
};

if (process.platform !== 'darwin') die('macOS only');

const existing = findIdentities().find((f) => f.name === SIGNING_NAME);
if (existing) {
  log(`"${SIGNING_NAME}" is already in the keychain (${existing.hash}); builds sign with it`);
  if (values.github) die('--github needs a new certificate; delete the existing one in Keychain Access first (that resets grants once)');
  process.exit(0);
}

const tmp = mkdtempSync(join(tmpdir(), 'bizzi-signing-'));
try {
  writeFileSync(
    join(tmp, 'cert.cnf'),
    [
      '[req]',
      'distinguished_name=dn',
      'x509_extensions=ext',
      'prompt=no',
      '[dn]',
      `CN=${SIGNING_NAME}`,
      '[ext]',
      'basicConstraints=critical,CA:false',
      'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=critical,codeSigning',
      '',
    ].join('\n'),
  );
  // The system LibreSSL: its PKCS#12 encryption is the kind `security import` reads.
  const openssl = '/usr/bin/openssl';
  const key = join(tmp, 'key.pem');
  const cert = join(tmp, 'cert.pem');
  const p12 = join(tmp, 'identity.p12');
  const password = randomBytes(24).toString('base64url');
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-keyout', key, '-out', cert, '-days', '7300', '-config', join(tmp, 'cert.cnf')], { stdio: 'ignore' });
  execFileSync(openssl, ['pkcs12', '-export', '-inkey', key, '-in', cert, '-out', p12, '-passout', `pass:${password}`, '-name', SIGNING_NAME], { stdio: 'ignore' });

  const keychain = join(homedir(), 'Library', 'Keychains', 'login.keychain-db');
  execFileSync('security', ['import', p12, '-k', keychain, '-P', password, '-T', '/usr/bin/codesign'], { stdio: 'ignore' });
  const created = findIdentities().find((f) => f.name === SIGNING_NAME);
  if (!created) die('imported, but codesign can\'t see the identity; check the login keychain');
  log(`created "${SIGNING_NAME}" (${created!.hash}) in the login keychain`);
  log('the first build that signs with it asks for your login password: choose Always Allow');

  if (values.github) {
    const gh = (name: string, body: string) => execFileSync('gh', ['secret', 'set', name], { input: body, stdio: ['pipe', 'ignore', 'inherit'] });
    gh('MACOS_SIGNING_P12', readFileSync(p12).toString('base64'));
    gh('MACOS_SIGNING_P12_PASSWORD', password);
    log('stored MACOS_SIGNING_P12 and MACOS_SIGNING_P12_PASSWORD as repo secrets; releases now sign with the same certificate');
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
