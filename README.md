# Git Overview

> Fork of [gino8080/orca-git-overview](https://github.com/gino8080/orca-git-overview) for a "home repo"
> layout: one home repo sits next to many project repos, some grouped in area folders
> (`personal/personal-home`, `personal/accessarche/order-mate`, ...). From the home repo's workspace
> the panel lists every repo in that folder tree, and you can browse and read their files and diffs
> without switching workspace. See [Changes in this fork](#changes-in-this-fork).

Orca's Source Control shows one repository at a time. If your project is a folder with several
repositories and no common `.git` (for example `project/api`, `project/web`, `project/docs`), you
end up opening each one to find out which has pending work, which is behind its remote and which
is on the wrong branch.

This plugin puts **every repository inside the active workspace folder** in one right-sidebar panel
of [Orca](https://github.com/stablyai/orca): status at a glance, a summary ("3 with changes",
"on 2 different branches") and a single **Fetch** for all of them.

## What it covers, and what it does not

| Your setup | Use |
| --- | --- |
| A folder whose sub-folders are **independent git repositories** (each with its own `.git`, no `.git` in the parent) | **This plugin.** It finds them by scanning the folder. |
| A folder workspace with **worktrees attached in Orca** | Orca's native Source Control, which builds its per-repo cards from attached-worktree lineage and never scans the disk. |
| A single repository | Orca's native Source Control. |

The plugin does not manage worktrees and does not list worktrees you attached in Orca. It reads plain
sub-repositories straight from disk.

## How it relates to Orca's Source Control

It **complements** the native Source Control view and does not replace it (Orca's plugin API has no
extension point for that view). Use the native view to stage, commit and review one repository; use
this panel to see all the repositories of a folder at once and to move between them. It does not
stage, commit or discard anything.

## Features

- **Repositories**: branch, ahead/behind, staged / modified / untracked / conflict counts, stash, last commit. Optional "only dirty" filter.
- **Files**: every file of the repo, like VS Code: files hidden by `.gitignore` are shown greyed (a wholly ignored folder such as `node_modules` lists its files when opened, at most 5000), as a tree whose folders load when opened, or a list you can filter by path. Changed files show their status letter and colour, and folders with changes inside are coloured with a dot. Clicking a file opens it in a central tab.
- **Changes**: file list (flat or tree) with status letters and +/- line counts. Clicking a file opens its diff in a central tab.
- **Diff**: side-by-side diff in an editor tab named after the file (`<file name>.gitdiff`, reused when you reopen the same file), for working-tree changes, commits and file history. A native Orca diff is available too.
- **File history**: commits that touched a file, following renames.
- **Branches**: local and remote. Switch branch (never forced) and Fetch run only from an explicit button.
- **Graph**: commit graph with lanes, branch/tag chips, commit detail and per-file diff. Resizable split between list and detail.

Everything is read-only except the explicit **Switch** and **Fetch** actions.

## Requirements

- Orca `>= 1.4.248`
- `git` >= 2.24 on `PATH` (the graph uses `--end-of-options`, branch switching uses `git switch`)
- Repositories must have `.git` as a **directory** to open diffs in the central tab (linked worktrees, where `.git` is a file, are not supported for that feature).

## How repositories are found

The plugin looks at the active workspace: if the workspace is itself a repository, every repository in
its parent folder is listed; otherwise, if its folder contains repositories, those are listed. Otherwise
it falls back to the **Container folder** setting.

Repositories are searched up to three folder levels deep (`api`, `clients/web`, `area/group/repo`),
never inside another repository, never in hidden folders, `node_modules`, `vendor`, `dist` or `build`,
and never through links (junctions or symlinks). Linked worktrees (`.git` is a file) are not listed.

### Repos outside the active workspace

A repo listed from a home repo's parent folder is usually not inside the active workspace. Its files and
diffs then open in the **active** workspace, so you never switch workspace and the repo needs no Orca
workspace of its own:

- diffs are written to `.orca-overview/diffs/<repo>/<path>.gitdiff` of the active workspace (keyed by
  repo and full path, so the same file name in two repos never shares a tab; the 20 newest are kept);
- files are copied to `.orca-overview/files/<repo>/<path>` of the active workspace and opened there.
  Saving the copy writes it to the real repo file, so the change shows in Files and Changes. If the repo
  file changed elsewhere since the copy was opened (or is gone), it is not touched: your version is kept
  under `.orca-overview/kept/<repo>/<path>` and the panel says so (the same happens if writing fails, e.g. a
  read-only file). An existing copy is never replaced on its own, since the editor may be saving it at
  that moment: when the repo file moved on, the panel warns that the copy is out of date and offers
  **Refresh copy**, which first keeps anything only in the copy under `kept/`. Files over 5 MB are not
  opened.

`.orca-overview/` is added to git's local exclude file of the repo that holds the folder (for a linked
worktree, the main repo's `info/exclude`), and git is asked to confirm it is ignored before anything is
written; if it is not, or if git already tracks anything inside `.orca-overview/`, nothing is written. The native Orca diff is skipped for these repos, because it would switch workspace.

## Settings

| Key | Meaning |
| --- | --- |
| `rootDir` | Absolute path of a folder that holds git repositories, searched three levels deep (fallback only). |
| `language` | Interface language: `auto` (system language), `en` or `it`. |
| `refreshSeconds` | Automatic refresh interval; `0` = manual. |

## Security notes

The plugin runs as a `trusted-worker`: its worker has your user's access and executes `git` (and, for
the native diff, the `orca` CLI). Every request is validated: repositories must be children of the scanned
folder, file paths must be relative without `..`, commit hashes must be hexadecimal, and untracked files
cannot be read through symlinks that leave the repository. Temporary diff files are written to
`.orca-overview/` in the repository (excluded locally through `.git/info/exclude`, never versioned) and overwritten at every preview. Git's local exclude is not a `.gitignore`: tools that only read `.gitignore` (`npm pack`, Docker build contexts, rsync, zip) will include the `.orca-overview/*.gitdiff` files, which hold the diffs you opened, so delete the folder before packaging a repository. It cannot live inside `.git`: Orca's file watcher ignores that folder, so an open diff tab would not refresh.

**Trust model.** The plugin assumes the *tracked content* of a repository can be hostile, not its `.git` folder. Background reads run `git` with `core.fsmonitor=false`, `color.ui=never`, no optional index locks and no external diff or textconv drivers. The explicit **Fetch** and **Switch** actions are different: they run `git` with the repository's own configuration (`core.sshCommand`, credential helpers, hooks such as `post-checkout`), exactly as if you ran them in a terminal. Do not use them on repositories whose `.git` you received from someone you do not trust.

**Windows.** The native diff needs `orca.exe` on `PATH`; without it the plugin falls back to its own preview.

## Develop

```sh
orca plugin validate .
orca plugin test .          # parsers, layout, validation
orca plugin dev watch .     # load into Orca with logs
npm install && npm run typecheck
```

`orca plugin types` does not work on Orca 1.4.248, so `types/orca.d.ts` declares the few API pieces used.

## Known limitations

- Interface languages: English and Italian (`shared/i18n.ts`). Orca has no translation API for plugins, so a language change needs a panel reload.
- Workspaces with the same name and branch are ambiguous when mapping the active workspace to a folder.
- Diffs larger than 400 KB are truncated.

## Changes in this fork

- The active workspace is found even when Orca reports its branch as `refs/heads/<name>`, or when the
  workspace name differs from its folder name (the upstream version then listed no repos at all).
- Repos are searched three levels deep from a home repo's parent folder.
- New **Files** tab, and files and diffs of repos outside the active workspace open in it.
- The active workspace is matched by the id Orca reports, so many `main` checkouts on `main` are no
  longer ambiguous.
- Redesigned panel: the repo list is grouped by folder (`area/repo`) in collapsible groups with change
  and behind counts, plus a repo filter. Clicking a repo opens its own view (back arrow, repo switcher,
  branch and status, then the tabs), and every tab uses the full panel height, the graph included.
- File and folder icons come from the icon theme installed in Orca (Material Icons when installed,
  with its light variant on light themes), read from Orca's plugin folder; without one, plain icons.
- New **Search** tab: `git grep` in the selected repo (tracked and new, not ignored, text files only),
  with match case, whole word and regex options. Results are grouped by file with the match
  highlighted; clicking one opens the file at that line (through the `orca` CLI's `file open --line`;
  without the CLI the file opens at the top). At most 2000 results, 100 per file.
- **Live refresh**: while a repo is open, the worker watches its folder (recursive `fs.watch`) and the
  panel long-polls it, so Changes, Files, Graph, Search and the branch status update within a moment of
  a file being added, removed or edited, or a commit, checkout or fetch. Git's object store, the
  plugin's previews and `node_modules` are ignored. Where folders cannot be watched, it checks every
  10 seconds instead.
- **Ignored files** in the Files tab, greyed like in VS Code; ignored folders list their files when opened.
- **Changed files** in the Files tab, like VS Code: a changed file shows its name in the status colour with
  its letter (M, A, D, R, U, `?` for new), and every folder above it is coloured with a dot (the most
  important change inside wins: conflict, then modified, deleted, renamed, added, new).
- **Files is the first tab**, then Changes.
- **Edits save back**: a copy of a file from a repo outside the workspace writes to the real repo file when
  saved, unless that file changed elsewhere meanwhile (then the edit is kept under `.orca-overview/kept/`).
- Dropdowns are drawn by the panel with Orca's theme colours (the native select was unreadable in dark
  themes).

## License

MIT, see `LICENSE`.
