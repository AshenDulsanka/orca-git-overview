/** Workspace come lo elenca `workspace.list` (solo i campi usati per riconoscere quello attivo). */
export interface WsInfo {
  id?: string;
  name: string;
  path: string;
  branch: string | null;
}

export type WsPick<T extends WsInfo> =
  { kind: 'found'; ws: T } | { kind: 'none' } | { kind: 'ambiguous'; names: string[] };

const inside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.replace(/[\\/]+$/, '') + '/');

/** `workspace.list` can report `refs/heads/main` where `readContext` says `main`. */
export const shortBranch = (branch: string | null | undefined): string =>
  (branch ?? '').replace(/^refs\/heads\//, '');

const baseName = (path: string): string =>
  path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';

/**
 * Riconosce il workspace attivo. `workspace.readContext` dà solo nome e branch: se più workspace
 * hanno la stessa coppia (es. due `develop` su `develop`) si usano le cartelle dei terminali del
 * workspace attivo (`terminalPaths`) per sceglierne uno; se non basta, si dichiara l'ambiguità
 * invece di prenderne uno a caso.
 *
 * Name first (then the folder name), branch only to tell same-named workspaces apart: a branch
 * spelled differently by the two host calls must not hide the only workspace with that name.
 */
export function pickWorkspace<T extends WsInfo>(
  list: T[],
  ctx: { displayName: string; branch: string; workspaceId?: string },
  terminalPaths: string[],
): WsPick<T> {
  // Newer Orca names the active workspace exactly: every main checkout is called `main` on
  // `main`, so name and branch alone cannot tell personal-home from ashen-home.
  const byId = ctx.workspaceId ? list.find((w) => w.id === ctx.workspaceId) : undefined;
  if (byId) return { kind: 'found', ws: byId };
  const named = list.filter((w) => w.name === ctx.displayName);
  let same = named.length ? named : list.filter((w) => baseName(w.path) === ctx.displayName);
  const sameBranch = same.filter((w) => shortBranch(w.branch) === shortBranch(ctx.branch));
  if (sameBranch.length) same = sameBranch;
  if (same.length === 0) return { kind: 'none' };
  if (same.length === 1) return { kind: 'found', ws: same[0] };
  const exact = same.filter((w) => terminalPaths.includes(w.path));
  if (exact.length === 1) return { kind: 'found', ws: exact[0] };
  // un terminale può stare in una sottocartella: vince il workspace più profondo che lo contiene
  const containing = same.filter((w) => terminalPaths.some((p) => inside(p, w.path)));
  if (containing.length > 0) {
    const deepest = Math.max(...containing.map((w) => w.path.length));
    const best = containing.filter((w) => w.path.length === deepest);
    if (best.length === 1) return { kind: 'found', ws: best[0] };
  }
  return { kind: 'ambiguous', names: same.map((w) => w.path) };
}
