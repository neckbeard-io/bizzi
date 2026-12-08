// Which repository paths end up in the installed desktop app (install:local skips builds that change none).

/** Whether a changed file can change what the installed app runs (core, ui, shell, packaging). */
export function affectsApp(file: string): boolean {
  if (/^(docs|\.github|deploy|apps\/mobile)\//.test(file)) return false;
  if (/(^|\/)test\//.test(file) || /\.test\.ts$/.test(file)) return false;
  if (/\.md$/.test(file) || file === 'LICENSE' || file === 'NOTICE') return false;
  if (file.startsWith('scripts/')) return /^scripts\/(install-local\.ts|release\/(build-desktop|mac-signing|changelog)\.ts)$/.test(file);
  return true;
}
