import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { references, selectTests } from './test-related.mjs';

const tree = {
  'package.json': '{}',
  'pnpm-lock.yaml': '',
  'README.md': '',
  'docs/guide.md': '',
  'install.sh': '',
  'deploy/unit.service': '',
  'scripts/install.test.mjs': "new URL('../install.sh', import.meta.url);",
  'packages/a/package.json': JSON.stringify({
    name: '@x/a',
    exports: {
      '.': { production: './dist/index.js', default: './src/index.ts' },
      './sub': { default: './src/sub.ts' },
    },
  }),
  'packages/a/src/index.ts': "export * from './inner.ts';",
  'packages/a/src/inner.ts': 'export const a = 1;',
  'packages/a/src/sub.ts': 'export const s = 1;',
  'packages/a/src/spawned.ts': 'console.log(1);',
  'packages/a/src/schema.json': '{}',
  'packages/a/test/index.test.ts': "import { a } from '../src/index.ts';",
  'packages/a/test/other.test.ts': "import { test } from 'node:test';",
  'packages/b/package.json': JSON.stringify({ name: '@x/b' }),
  'packages/b/test/uses-a.test.ts': "import { a } from '@x/a';",
  'packages/b/test/uses-sub.test.ts':
    "const sub = await import('@x/a/sub');\nconst child = join(import.meta.dirname, '..', 'fixtures', 'child.mjs');",
  'packages/b/fixtures/child.mjs': '',
  'packages/storage-sqlite/drizzle/0001.sql': '',
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-related-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(tree)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const files = Object.keys(tree);
  return (...changed) => selectTests(root, files, changed);
}

test('references finds imports, dynamic imports and file URLs', () => {
  assert.deepEqual(
    references(
      [
        "import type { A } from './a.ts';",
        "export { b } from '../b.ts';",
        "import './side.ts';",
        "await import('@x/a/sub');",
        "new URL('../fixtures/run.mjs', import.meta.url);",
        "resolve(import.meta.dirname, '..', 'fixtures', 'claude.mjs');",
      ].join('\n'),
    ).sort(),
    [
      '../b.ts',
      '../fixtures/run.mjs',
      './../fixtures/claude.mjs',
      './a.ts',
      './side.ts',
      '@x/a/sub',
    ],
  );
});

test('a source file selects the tests that reach it, across packages', async (t) => {
  const select = await fixture(t);
  assert.deepEqual(select('packages/a/src/inner.ts'), {
    full: false,
    reasons: ['packages/a/src/inner.ts: 2 test file(s) reach it'],
    tests: ['packages/a/test/index.test.ts', 'packages/b/test/uses-a.test.ts'],
  });
  assert.deepEqual(select('packages/a/src/sub.ts').tests, [
    'packages/b/test/uses-sub.test.ts',
  ]);
  assert.deepEqual(select('packages/b/fixtures/child.mjs').tests, [
    'packages/b/test/uses-sub.test.ts',
  ]);
  assert.deepEqual(select('packages/a/test/other.test.ts').tests, [
    'packages/a/test/other.test.ts',
  ]);
});

test('root configuration, the lockfile, migrations and schema run the full suite', async (t) => {
  const select = await fixture(t);
  for (const path of [
    'package.json',
    'pnpm-lock.yaml',
    'packages/storage-sqlite/drizzle/0001.sql',
    'schema/tsugimori.schema.json',
    'packages/storage-sqlite/src/schema.ts',
  ])
    assert.equal(select('packages/a/src/sub.ts', path).full, true, path);
});

test('a non-code file of a package runs that package’s tests', async (t) => {
  const select = await fixture(t);
  assert.deepEqual(select('packages/a/src/schema.json').tests, [
    'packages/a/test/index.test.ts',
    'packages/a/test/other.test.ts',
  ]);
});

test('a file no test imports runs its package’s tests', async (t) => {
  const select = await fixture(t);
  assert.deepEqual(select('packages/a/src/spawned.ts').tests, [
    'packages/a/test/index.test.ts',
    'packages/a/test/other.test.ts',
  ]);
});

test('documentation selects no tests; other root files select their readers or the full suite', async (t) => {
  const select = await fixture(t);
  assert.deepEqual(select('README.md', 'docs/guide.md'), {
    full: false,
    reasons: [],
    tests: [],
  });
  assert.deepEqual(select('install.sh').tests, ['scripts/install.test.mjs']);
  assert.equal(select('deploy/unit.service').full, true);
});
