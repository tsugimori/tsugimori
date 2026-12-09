#!/usr/bin/env node
import {
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

const root = process.env.LAUNCHER_FIXTURE;
const program = basename(process.argv[1]);
const args = process.argv.slice(2);
const cwd = process.cwd();
const currentSlot = args[0] === '-C' ? args[1] : cwd;
const slot = basename(currentSlot);
const log = (event, fields = {}) => {
  appendFileSync(
    join(root, 'events'),
    JSON.stringify({ event, ...fields }) + '\n',
  );
};
const from = 'a'.repeat(40);
const latest = join(root, 'latest');
const to = existsSync(latest) ? readFileSync(latest, 'utf8') : 'b'.repeat(40);

if (program === 'corepack') {
  const step = args[1] === '-s' ? args[2] : args[1];
  log(step, { slot });
  if (step === 'build') {
    while (existsSync(join(root, 'hold-build')))
      await new Promise((resolve) => setTimeout(resolve, 15));
    if (existsSync(join(root, 'build-error'))) {
      console.error('expected build log tail');
      process.exit(1);
    }
  }
  if (step === 'build' || step === 'check')
    writeFileSync(join(cwd, 'built'), '');
} else {
  const [op, ...rest] = args.slice(args[0] === '-C' ? 2 : 1);
  switch (op) {
    case 'rev-parse':
      console.log(
        args[0] === '-C' ? readFileSync(join(currentSlot, 'head'), 'utf8') : to,
      );
      break;
    case 'fetch':
      if (rest.at(-1).startsWith('+refs/notes/')) {
        log('fetch-notes', { args: rest });
        if (existsSync(join(root, 'notes-fetch-error'))) {
          console.error("fatal: couldn't find remote ref refs/notes/checks");
          process.exit(128);
        }
        break;
      }
      if (existsSync(join(root, 'fetch-error'))) {
        console.error('expected fetch error');
        process.exit(1);
      }
      log('fetch');
      break;
    case 'rev-list':
      if (rest.join(' ') !== '--count ' + from + '..' + to)
        throw new Error(rest.join(' '));
      console.log(existsSync(join(root, 'long-history')) ? 23 : 1);
      break;
    case 'log':
      if (
        rest.join(' ') !==
        '--max-count=20 --format=%H%x00%s ' + from + '..' + to
      )
        throw new Error(rest.join(' '));
      console.log(to + '\0fix: update test fixture');
      if (existsSync(join(root, 'long-history')))
        for (let i = 1; i < 20; i++)
          console.log(i.toString(16).padStart(40, '0') + '\0subject ' + i);
      break;
    case 'notes':
      // Every tree passed the full check unless the test says otherwise.
      if (
        existsSync(join(root, 'unchecked')) ||
        existsSync(join(root, 'notes-fetch-error'))
      )
        process.exit(1);
      log('notes', { args: rest });
      console.log('pnpm check passed');
      break;
    case 'diff':
      console.log('packages/storage-sqlite/drizzle/migration.sql');
      break;
    case 'remote':
      if (rest.join(' ') !== 'get-url -- origin') process.exit(2);
      console.log(
        existsSync(join(root, 'github-origin'))
          ? 'https://github.com/example/framework.git'
          : 'https://example.test/example/framework.git',
      );
      break;
    case 'checkout':
      log('checkout', { slot, args: rest });
      writeFileSync(join(currentSlot, 'head'), rest.at(-1));
      break;
    case 'clean':
      log('clean', { slot, args: rest });
      rmSync(join(currentSlot, 'built'), { force: true });
      break;
    default:
      throw new Error('Unexpected git call: ' + args.join(' '));
  }
}
