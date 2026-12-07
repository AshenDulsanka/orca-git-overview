// File and folder icons from an icon theme installed in Orca (for example Material Icons).
// The worker reads the theme; the panel only maps names to icon ids and asks for their images.

/** One icon theme, normalised: every value is an icon id (an `.svg` path inside its plugin). */
export interface IconTheme {
  file: string;
  folder: string;
  folderOpen: string;
  /** Lower-case file name -> icon id. */
  fileNames: Record<string, string>;
  /** Lower-case extension without the dot (`ts`, `d.ts`) -> icon id. */
  fileExtensions: Record<string, string>;
  folderNames: Record<string, string>;
  folderNamesExpanded: Record<string, string>;
}

const lowerKeys = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, id] of Object.entries(v as Record<string, unknown>))
    if (typeof id === 'string') out[k.toLowerCase()] = id;
  return out;
};

/** Reads an Orca icon theme file (`schemaVersion` 1). Null when it is not one. */
export function normalizeIconTheme(raw: unknown): IconTheme | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const icons = lowerKeys(t.icons);
  if (!icons.file) return null;
  return {
    file: icons.file,
    folder: icons.folder ?? icons.file,
    folderOpen: icons['folder-open'] ?? icons.folder ?? icons.file,
    fileNames: lowerKeys(t.fileNames),
    fileExtensions: lowerKeys(t.fileExtensions),
    folderNames: lowerKeys(t.folderNames),
    folderNamesExpanded: lowerKeys(t.folderNamesExpanded),
  };
}

/** Icon id of a file: exact name first, then the longest matching extension (`d.ts` before `ts`). */
export function fileIconId(theme: IconTheme, path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const byName = theme.fileNames[name];
  if (byName) return byName;
  for (let i = name.indexOf('.'); i >= 0; i = name.indexOf('.', i + 1)) {
    const id = theme.fileExtensions[name.slice(i + 1)];
    if (id) return id;
  }
  return theme.file;
}

export function folderIconId(theme: IconTheme, name: string, open: boolean): string {
  const key = name.toLowerCase();
  return (
    (open ? theme.folderNamesExpanded[key] : theme.folderNames[key]) ??
    (open ? theme.folderOpen : theme.folder)
  );
}

/** Every icon id the theme names: the only ids the worker will read. */
export function iconIds(theme: IconTheme): Set<string> {
  return new Set([
    theme.file,
    theme.folder,
    theme.folderOpen,
    ...Object.values(theme.fileNames),
    ...Object.values(theme.fileExtensions),
    ...Object.values(theme.folderNames),
    ...Object.values(theme.folderNamesExpanded),
  ]);
}
