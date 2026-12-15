// Setup text that sends the user to an outside site must carry a link to the
// page, so they can open it straight from the chat (AGENTS.md, User-facing
// behavior). This scans every plugin and package source for string and
// template literals that name such a site and fails when one has no URL.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const root = new URL('..', import.meta.url).pathname;

/** Names of outside sites and consoles that setup text sends users to. */
const sites =
  /Developer Portal|BotFather|LINE Developers Console|Claude Console|Cloudflare dashboard|Azure portal|web vault|網頁版密碼庫/u;
const link = /https:\/\/|linkPart\(/u;

/** Names of constants in the file that hold a URL, such as `const portal = 'https://…'`. */
function urlNames(source) {
  const names = [];
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isStringLiteralLike(node.initializer) &&
      node.initializer.text.startsWith('https://')
    )
      names.push(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

function linked(literal, names) {
  return (
    link.test(literal) ||
    names.some((name) => literal.includes('${' + name + '}'))
  );
}

async function* sources(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'test', 'ui', '.nuxt'].includes(entry.name))
      continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (/(?<!\.d)\.ts$/u.test(entry.name)) yield path;
  }
}

function parse(file, text) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

function literals(source) {
  const found = [];
  const visit = (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateExpression(node)
    ) {
      found.push(node.getText(source));
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test('setup text that names an outside site links to it', async () => {
  const missing = [];
  let named = 0;
  for (const dir of ['plugins', 'packages'])
    for await (const file of sources(join(root, dir))) {
      const source = parse(file, await readFile(file, 'utf8'));
      const names = urlNames(source);
      for (const literal of literals(source)) {
        if (!sites.test(literal)) continue;
        named++;
        if (!linked(literal, names))
          missing.push(`${relative(root, file)}: ${literal}`);
      }
    }
  assert.ok(named > 0, 'no setup text names an outside site');
  assert.deepEqual(missing, []);
});

test('the scan flags a site name without a link and accepts one with a link', () => {
  const source = parse(
    'sample.ts',
    "const portal = 'https://discord.com/developers/applications';\n" +
      "const a = 'Open the Discord Developer Portal.';\n" +
      "const b = 'Open https://t.me/BotFather.';\n" +
      'const c = `Open the LINE Developers Console: ${linkPart(url)}`;\n' +
      'const d = `Open the Discord Developer Portal (${portal}).`;\n' +
      'const e = `Open the Discord Developer Portal (${other}).`;\n',
  );
  const names = urlNames(source);
  const [, bare, plain, marked, named, unknown] = literals(source);
  assert.deepEqual(names, ['portal']);
  assert.ok(sites.test(bare) && !linked(bare, names));
  assert.ok(linked(plain, names) && linked(marked, names));
  assert.ok(linked(named, names) && !linked(unknown, names));
});
