// Setup lines for pairing a new machine with a hub (Settings › Devices & machines › Pair new machine).

/** The installer (install.sh) on the main branch: it installs the newest stable, or dev with --dev. */
export const INSTALL_SCRIPT = 'https://raw.githubusercontent.com/neckbeard-io/bizzi/main/scripts/install.sh';

/** `s` as one shell word: as is when it's plain, else single-quoted. */
function shellWord(s: string): string {
  return /^[\w.@%+=:,/-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The shell lines that pair a host install or a container with this hub. */
export function machineSetup(kind: 'host' | 'container', o: { hubUrl: string; code: string; name: string; dev: boolean }): string {
  const name = o.name.trim();
  if (kind === 'host') {
    return `curl -fsSL ${INSTALL_SCRIPT} \\\n  | bash -s -- --node --hub ${o.hubUrl} --code ${o.code}${name ? ` --name ${shellWord(name)}` : ''}${o.dev ? ' --dev' : ''}`;
  }
  const ws = `${o.hubUrl.replace(/^http/, 'ws')}/ws/node`;
  return `# .env next to docker-compose.yml, then: docker compose up -d node\nBIZZI_HUB_URL=${ws}\nBIZZI_PAIR_CODE=${o.code}${name ? `\nBIZZI_MACHINE_NAME=${name}` : ''}`;
}
