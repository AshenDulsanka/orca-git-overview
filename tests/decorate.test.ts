import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decorations } from '../shared/decorate';
import type { ChangedFile, FileGroup } from '../src/protocol';

const f = (path: string, code: string, group: FileGroup): ChangedFile => ({
  path,
  code,
  group,
  added: null,
  deleted: null,
});

test('decorations: each changed file gets its letter', () => {
  const d = decorations([f('a.ts', 'M', 'unstaged'), f('new.ts', '?', 'untracked')]);
  assert.equal(d.files.get('a.ts'), 'M');
  assert.equal(d.files.get('new.ts'), '?');
  assert.equal(d.dirs.size, 0);
});

test('decorations: staged then changed again shows the working-tree letter, a conflict wins', () => {
  const d = decorations([
    f('x.ts', 'A', 'staged'),
    f('x.ts', 'M', 'unstaged'),
    f('y.ts', 'M', 'unstaged'),
    f('y.ts', 'U', 'conflict'),
    f('z.ts', 'D', 'staged'),
  ]);
  assert.equal(d.files.get('x.ts'), 'M');
  assert.equal(d.files.get('y.ts'), 'U');
  assert.equal(d.files.get('z.ts'), 'D');
});

test('decorations: every parent folder takes the most important change inside', () => {
  const d = decorations([
    f('src/a/new.ts', '?', 'untracked'),
    f('src/a/b/c.ts', 'M', 'unstaged'),
    f('src/x.ts', 'U', 'conflict'),
    f('docs/readme.md', 'A', 'staged'),
  ]);
  assert.equal(d.dirs.get('src/'), 'U');
  assert.equal(d.dirs.get('src/a/'), 'M');
  assert.equal(d.dirs.get('src/a/b/'), 'M');
  assert.equal(d.dirs.get('docs/'), 'A');
  assert.equal(d.dirs.has('src'), false);
});
