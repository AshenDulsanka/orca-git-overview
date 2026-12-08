import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickWorkspace } from '../shared/workspace';

const ws = (name: string, path: string, branch: string | null = 'develop') => ({
  name,
  path,
  branch,
});
const ctx = { displayName: 'develop', branch: 'develop' };

test('pickWorkspace: un solo candidato', () => {
  const list = [ws('develop', '/a/CORE-PDF'), ws('main', '/a/x', 'main')];
  assert.deepEqual(pickWorkspace(list, ctx, []), { kind: 'found', ws: list[0] });
});

test('pickWorkspace: nessun candidato', () => {
  assert.deepEqual(pickWorkspace([ws('main', '/a', 'main')], ctx, []), { kind: 'none' });
});

test('pickWorkspace: omonimi risolti dal terminale', () => {
  const list = [ws('develop', '/a/CORE-PDF'), ws('develop', '/a/aily-instruments')];
  assert.deepEqual(pickWorkspace(list, ctx, ['/a/aily-instruments']), {
    kind: 'found',
    ws: list[1],
  });
});

test('pickWorkspace: terminale in una sottocartella, vince il più profondo', () => {
  const list = [ws('develop', '/a'), ws('develop', '/a/b')];
  assert.deepEqual(pickWorkspace(list, ctx, ['/a/b/src']), {
    kind: 'found',
    ws: list[1],
  });
});

test('pickWorkspace: omonimi senza terminali = ambiguo', () => {
  const list = [ws('develop', '/a/CORE-PDF'), ws('develop', '/a/aily-instruments')];
  assert.deepEqual(pickWorkspace(list, ctx, []), {
    kind: 'ambiguous',
    names: ['/a/CORE-PDF', '/a/aily-instruments'],
  });
});

test('pickWorkspace: branch spelled refs/heads/main still matches main', () => {
  const list = [ws('personal-home', 'E:/dev/personal/personal-home', 'refs/heads/main')];
  assert.deepEqual(
    pickWorkspace(list, { displayName: 'personal-home', branch: 'main' }, []),
    { kind: 'found', ws: list[0] },
  );
});

test('pickWorkspace: a different branch does not hide the only workspace with that name', () => {
  const list = [ws('personal-home', '/p/personal-home', null), ws('other', '/p/o', 'main')];
  assert.deepEqual(
    pickWorkspace(list, { displayName: 'personal-home', branch: 'main' }, []),
    { kind: 'found', ws: list[0] },
  );
});

test('pickWorkspace: falls back to the folder name when the display name differs', () => {
  const list = [ws('Personal Home', 'E:\\dev\\personal\\personal-home', 'main')];
  assert.deepEqual(
    pickWorkspace(list, { displayName: 'personal-home', branch: 'main' }, []),
    { kind: 'found', ws: list[0] },
  );
});

test('pickWorkspace: /ab non è dentro /a', () => {
  const list = [ws('develop', '/a'), ws('develop', '/ab')];
  assert.deepEqual(pickWorkspace(list, ctx, ['/ab/x']), { kind: 'found', ws: list[1] });
});

test('pickWorkspace: workspaceId picks the exact workspace among many `main` on `main`', () => {
  const list = [
    { id: 'a', name: 'main', path: 'E:/dev/spaceylon/ashen-home', branch: 'main' },
    { id: 'p', name: 'main', path: 'E:/dev/personal/personal-home', branch: 'main' },
    { id: 'm', name: 'main', path: 'E:/dev/spaceylon/mark85', branch: 'main' },
  ];
  const c = { displayName: 'main', branch: 'main', workspaceId: 'p' };
  assert.deepEqual(pickWorkspace(list, c, []), { kind: 'found', ws: list[1] });
  // Unknown id (older or other host): falls back to name and branch, here ambiguous.
  assert.equal(pickWorkspace(list, { ...c, workspaceId: 'x' }, []).kind, 'ambiguous');
});
