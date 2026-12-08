export {};

export interface RepoStatus {
  name: string;
  path: string;
  branch: string;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicts: number;
  stash: number;
  lastCommitAt: number | null;
  lastCommitSubject: string;
  error?: string;
  /** Panel only: shown before its status has loaded. */
  pending?: boolean;
}

/** Esito del fetch di un repo: `error` assente = riuscito. */
export interface FetchResult {
  name: string;
  error?: string;
}

/** Motivo per cui un'apertura nel workspace non è riuscita (il pannello lo traduce). */
export type OpenFailure =
  | 'no-workspace'
  | 'git-not-dir'
  | 'preview-dir-unsafe'
  | 'not-file'
  | 'too-large'
  | 'not-ignored';

export type FileGroup = 'staged' | 'unstaged' | 'untracked' | 'conflict';

/** File con stato e righe aggiunte/tolte (`null` = binario o sconosciuto). */
export interface FileEntry {
  path: string;
  origPath?: string;
  /** Lettera di stato git (M, A, D, R, C, T, ?, U). */
  code: string;
  added: number | null;
  deleted: number | null;
  /** Hidden by .gitignore (Files tab): shown greyed. */
  ignored?: boolean;
}

export interface ChangedFile extends FileEntry {
  group: FileGroup;
}

export interface Branch {
  /** Nome breve: `develop` oppure `origin/develop`. */
  name: string;
  remote: boolean;
  current: boolean;
  upstream: string | null;
  /** Esempio: `[ahead 1, behind 2]`. */
  track: string;
  at: number | null;
}

/** One matching line of a repo search. `spans` = the matches in `text`, as [start, end). */
export interface SearchHit {
  path: string;
  line: number;
  text: string;
  spans: [number, number][];
  /** Characters cut from the start of a long line. */
  cut?: number;
}

export interface Commit {
  hash: string;
  author: string;
  at: number;
  subject: string;
}

/** Commit che ha toccato un file; `path` è il nome del file in quel commit (rinomine incluse). */
export interface FileCommit extends Commit {
  path: string;
}

export interface GraphRef {
  name: string;
  kind: 'head' | 'remote' | 'tag';
  /** Branch su cui è HEAD. */
  current?: boolean;
}

export interface GraphCommit extends Commit {
  parents: string[];
  refs: GraphRef[];
}

declare module 'orca' {
  interface PluginRequests {
    /** The scanned folder and its repo names only (no git): answers in milliseconds. */
    'repos.names': { output: { root: string; source: string; repos: { name: string; path: string }[] } };
    'repos.list': {
      output: { root: string; source: string; repos: RepoStatus[]; tookMs: number };
    };
    'repo.files': {
      input: { path: string };
      output: { files: ChangedFile[]; total: number };
    };
    /**
     * Opens a repo file in the central editor. A repo outside the active workspace opens as a
     * copy under `.orca-overview/files/<repo>/` of the active workspace, so the user stays there.
     */
    'file.open': {
      input: { repoPath: string; file: string; line?: number };
      output: { opened: boolean; reason?: OpenFailure };
    };
    /** Saved copies that could not be written to their repo file (it changed there meanwhile). */
    'file.saveState': {
      input: Record<string, never>;
      output: { conflicts: { repo: string; file: string; copy: string; yours: string; reason: 'changed' | 'failed' | 'stale' | 'kept' | 'unrefreshed' }[] };
    };
    'file.dismissConflicts': {
      input: Record<string, never>;
      output: { ok: boolean };
    };
    /** Replace a copy with its repo version, keeping what the copy held under `kept/` first. */
    'file.refreshCopy': {
      input: { copy: string };
      output: { ok: boolean };
    };
    /**
     * `git grep` in the repo: tracked and new non-ignored files, text only. Case-insensitive unless
     * `matchCase`; `regex` = extended regex, else a fixed string; `word` = whole words only.
     */
    'repo.search': {
      input: { path: string; query: string; matchCase: boolean; regex: boolean; word: boolean };
      output: {
        hits: SearchHit[];
        /** More results than shown overall. */
        truncated: boolean;
        /** Files where git stopped at `perFileLimit` matching lines. */
        cappedFiles?: string[];
        perFileLimit?: number;
        error?: string;
      };
    };
    /** Every tracked file plus new files that are not ignored (`git ls-files`), sorted. */
    'repo.tree': {
      input: { path: string };
      /** ignoredFiles/ignoredDirs: what .gitignore hides; a folder's files come from repo.ignoredDir. */
      output: { files: string[]; total: number; ignoredFiles: string[]; ignoredDirs: string[] };
    };
    'repo.ignoredDir': {
      input: { path: string; dirs: string[] };
      /**
       * files per folder listed; truncated: listed only in part (shared cap); skipped: not listed,
       * cap used up (ask again); failed: gone or no longer ignored.
       */
      output: { files: Record<string, string[]>; truncated: string[]; skipped: string[]; failed: string[] };
    };
    /** Scrive su .git (refs remoti): solo su azione esplicita dell'utente. Un repo per richiesta. */
    'repo.fetch': {
      input: { path: string };
      output: { error?: string };
    };
    'file.diff': {
      input: { path: string; file: string; group: FileGroup };
      output: { diff: string; truncated: boolean };
    };
    /**
     * Scrive `.orca-overview/<nome-file>.gitdiff` (esclusa via `.git/info/exclude`; stesso nome file = tab riusato) e lo apre nel tab centrale.
     * Con `hash` mostra il diff del file in quel commit (`origFile` per le rinomine), altrimenti quello del working tree.
     */
    'file.diff.open': {
      input: {
        path: string;
        file: string;
        group: FileGroup;
        engine?: 'native' | 'plugin';
        hash?: string;
        origFile?: string;
      };
      output: { opened: boolean; reason?: OpenFailure };
    };
    'repo.branches': { input: { path: string }; output: { branches: Branch[] } };
    /** Scrive su .git (cambia il branch): solo su azione esplicita dell'utente. */
    'repo.switch': {
      input: { path: string; branch: string; remote: boolean };
      output: { ok: boolean; message: string };
    };
    'file.log': {
      input: { path: string; file: string };
      output: { commits: FileCommit[]; truncated: boolean };
    };
    'repo.graph': {
      input: { path: string; limit: number; remotes: boolean; branch?: string };
      output: { commits: GraphCommit[]; head: string | null; hasMore: boolean };
    };
    'commit.detail': {
      input: { path: string; hash: string };
      output: { body: string; files: FileEntry[] };
    };
    'commit.diff': {
      input: { path: string; hash: string; file: string; origFile?: string };
      output: { diff: string; truncated: boolean };
    };
    'repo.open': { input: { path: string }; output: { opened: boolean } };
    /**
     * Long poll: answers when the repo's files change (`changed`), or after about 25 s. Pass the
     * `version` of the last answer; none (first call) answers at once with the current one.
     * `watching` false: this machine cannot watch the folder, so the panel polls on a timer.
     */
    'repo.wait': {
      input: { path: string; version?: number; gen?: string };
      output: { version: number; gen: string; changed: boolean; watching: boolean };
    };
    /** The installed icon theme (Material when present), dark and light variants; null when none. */
    'icons.theme': {
      output: {
        dark: import('../shared/icons').IconTheme | null;
        light: import('../shared/icons').IconTheme | null;
      };
    };
    /** Icon images as `data:image/svg+xml` URLs, keyed by icon id. Unknown ids are left out. */
    'icons.get': { input: { ids: string[] }; output: { icons: Record<string, string> } };
  }
}
