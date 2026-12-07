import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileIconId, folderIconId, iconIds, normalizeIconTheme } from '../shared/icons';
import { findIconThemes, insideDir, orcaPluginsDir, realInside } from '../src/worker';

const raw = {
  schemaVersion: 1,
  icons: { file: 'icons/file.svg', folder: 'icons/folder.svg', 'folder-open': 'icons/folder-open.svg' },
  fileNames: { 'Package.json': 'icons/nodejs.svg' },
  fileExtensions: { ts: 'icons/ts.svg', 'd.ts': 'icons/dts.svg', md: 'icons/md.svg' },
  folderNames: { src: 'icons/folder-src.svg' },
  folderNamesExpanded: { src: 'icons/folder-src-open.svg' },
};

test('icons: name first, then the longest extension, then the default', () => {
  const t = normalizeIconTheme(raw)!;
  assert.equal(fileIconId(t, 'web/package.json'), 'icons/nodejs.svg'); // case-insensitive name
  assert.equal(fileIconId(t, 'types/index.d.ts'), 'icons/dts.svg');
  assert.equal(fileIconId(t, 'src/app.ts'), 'icons/ts.svg');
  assert.equal(fileIconId(t, 'README.MD'), 'icons/md.svg');
  assert.equal(fileIconId(t, 'Makefile'), 'icons/file.svg');
  assert.equal(folderIconId(t, 'src', false), 'icons/folder-src.svg');
  assert.equal(folderIconId(t, 'src', true), 'icons/folder-src-open.svg');
  assert.equal(folderIconId(t, 'other', true), 'icons/folder-open.svg');
  assert.ok(iconIds(t).has('icons/dts.svg'));
  assert.equal(normalizeIconTheme({ icons: {} }), null);
  assert.equal(normalizeIconTheme(null), null);
});

test('icons: insideDir refuses paths that leave the plugin folder', () => {
  assert.equal(insideDir('/p', '../x.svg'), null);
  assert.equal(insideDir('/p', 'icons\\..\\..\\x.svg'), null);
  assert.equal(insideDir('/p', '/etc/x.svg'), null);
  assert.equal(insideDir('/p', ''), null);
  assert.equal(insideDir('/p', 'icons/a.svg'), join('/p', 'icons/a.svg'));
});

test('icons: plugin folder per platform', () => {
  assert.equal(orcaPluginsDir('win32', { APPDATA: 'C:\\U\\AppData\\Roaming' }, 'C:\\U'), join('C:\\U\\AppData\\Roaming', 'orca', 'plugins'));
  assert.equal(orcaPluginsDir('darwin', {}, '/Users/a'), join('/Users/a', 'Library', 'Application Support', 'orca', 'plugins'));
  assert.equal(orcaPluginsDir('linux', {}, '/home/a'), join('/home/a', '.config', 'orca', 'plugins'));
});

test('icons: findIconThemes prefers Material and its light variant, from plugins.lock.json', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-overview-icons-'));
  try {
    const plugin = (key: string, hash: string, themes: { id: string; path: string }[]) => {
      const dir = join(root, key, hash);
      mkdirSync(join(dir, 'icons'), { recursive: true });
      writeFileSync(join(dir, 'orca-plugin.json'), JSON.stringify({ contributes: { iconThemes: themes } }));
      return dir;
    };
    plugin('acme.other-icons', 'a'.repeat(64), [{ id: 'other', path: 'icons/theme.json' }]);
    const mat = plugin('stablyai.orca-material-icons', 'b'.repeat(64), [
      { id: 'material', path: 'icons/theme.json' },
      { id: 'material-light', path: 'icons/theme-light.json' },
    ]);
    writeFileSync(join(root, 'acme.other-icons', 'a'.repeat(64), 'icons', 'theme.json'), JSON.stringify(raw));
    writeFileSync(join(mat, 'icons', 'theme.json'), JSON.stringify(raw));
    writeFileSync(
      join(mat, 'icons', 'theme-light.json'),
      JSON.stringify({ ...raw, fileExtensions: { ts: 'icons/ts_light.svg' } }),
    );
    writeFileSync(
      join(root, 'plugins.lock.json'),
      JSON.stringify({
        plugins: {
          'acme.other-icons': { contentHash: 'a'.repeat(64) },
          'stablyai.orca-material-icons': { contentHash: 'b'.repeat(64) },
          '../evil': { contentHash: 'c'.repeat(64) },
        },
      }),
    );
    const found = await findIconThemes(root);
    assert.ok(found);
    assert.equal(found.dir, mat);
    assert.equal(found.dark.fileExtensions.ts, 'icons/ts.svg');
    assert.equal(found.light.fileExtensions.ts, 'icons/ts_light.svg');
    assert.equal(await findIconThemes(join(root, 'missing')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('icons: realInside refuses a file reached through a linked parent folder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-overview-link-'));
  try {
    const plugin = join(root, 'plugin');
    const outside = join(root, 'outside');
    mkdirSync(join(plugin, 'icons'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(plugin, 'icons', 'ok.svg'), '<svg/>');
    writeFileSync(join(outside, 'secret.svg'), '<svg/>');
    assert.ok(await realInside(plugin, 'icons/ok.svg'));
    assert.equal(await realInside(plugin, 'icons'), null); // a folder, not a file
    assert.equal(await realInside(plugin, 'icons/missing.svg'), null);
    let linked = true;
    try {
      symlinkSync(outside, join(plugin, 'linked'), 'junction');
    } catch {
      linked = false; // links not allowed on this machine: nothing more to check
    }
    if (linked) assert.equal(await realInside(plugin, 'linked/secret.svg'), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
