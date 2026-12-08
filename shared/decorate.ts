// Files tab decorations, like VS Code's explorer: a changed file shows its status letter and colour,
// and every folder above it takes the colour of the most important change inside.
import type { ChangedFile } from '../src/protocol';

/** Most important first: a folder shows the first of these found among its files. */
const RANK = ['U', 'M', 'D', 'R', 'T', 'A', 'C', '?'];
const rank = (code: string): number => {
  const i = RANK.indexOf(code);
  return i < 0 ? RANK.length : i;
};
const pick = (a: string | undefined, b: string): string => (a && rank(a) <= rank(b) ? a : b);

export interface Decorations {
  /** Repo-relative file path → status letter. */
  files: Map<string, string>;
  /** Folder path with a trailing slash (`src/a/`) → status letter of its most important change. */
  dirs: Map<string, string>;
}

/**
 * Status letters for the Files tab, from the Changes list. A file both staged and changed again
 * shows its working-tree letter (what is on disk now), and a conflict wins over everything.
 */
export function decorations(changes: ChangedFile[]): Decorations {
  const files = new Map<string, string>();
  const groupOrder = { conflict: 0, unstaged: 1, untracked: 1, staged: 2 } as const;
  const best = new Map<string, ChangedFile>();
  for (const f of changes) {
    if (!f.code) continue;
    const prev = best.get(f.path);
    if (!prev || groupOrder[f.group] < groupOrder[prev.group]) best.set(f.path, f);
  }
  for (const [path, f] of best) files.set(path, f.code);
  const dirs = new Map<string, string>();
  for (const [path, code] of files) {
    const parts = path.split('/');
    let dir = '';
    for (const part of parts.slice(0, -1)) {
      dir += part + '/';
      dirs.set(dir, pick(dirs.get(dir), code));
    }
  }
  return { files, dirs };
}
