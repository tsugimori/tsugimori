import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const allowed = new Set(['@tsugimori/config', '@tsugimori/plugin-sdk']);

test('egress has no dependency on core or Playwright', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('package.json', root), 'utf8'),
  ) as Record<string, Record<string, string> | undefined>;
  for (const group of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ])
    for (const name of Object.keys(manifest[group] ?? {}))
      assert.ok(allowed.has(name), `Unexpected ${group} entry: ${name}`);

  const src = new URL('src/', root);
  for (const file of await readdir(src, { recursive: true })) {
    if (!file.endsWith('.ts')) continue;
    const url = new URL(file, src);
    const source = await readFile(url, 'utf8');
    const imports =
      /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]/gu;
    for (const [, name] of source.matchAll(imports)) {
      if (name!.startsWith('.'))
        assert.ok(
          new URL(name!, url).href.startsWith(src.href),
          `${file} imports ${name}`,
        );
      else
        assert.ok(
          isBuiltin(name!) || allowed.has(name!),
          `${file} imports ${name}`,
        );
    }
  }
});
