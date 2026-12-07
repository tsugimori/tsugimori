import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { inspect, parseArgs } from 'node:util';

import type { DevMode } from '../../core/test-support/replay.ts';

import {
  compareExpected,
  devModes,
  parseExpected,
  parseReplayInput,
  parseTicketMap,
  renderMarkdown,
  runReplay,
} from '../../core/test-support/replay.ts';
import { defaultRegistry } from '../src/index.ts';

/**
 * `corepack pnpm replay`: replays an exported chat thread through the real
 * gateway pipeline and writes a JSON report and a Markdown summary. See
 * docs/replay.md.
 */
const usage =
  'Usage: corepack pnpm replay --input <thread.json> --workspace <dir> --owner <username> [--root <id>] [--from <id>] [--to <id>] [--limit <n>] [--agent <id>] [--model <model>] [--dev current|on|off] [--out <report.json>] [--expected <labels.json>] [--ticket-map <map.json>]';

async function readJson(path: string) {
  return JSON.parse(await readFile(resolve(path), 'utf8')) as unknown;
}

async function main(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      input: { type: 'string' },
      workspace: { type: 'string' },
      owner: { type: 'string' },
      root: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      limit: { type: 'string' },
      agent: { type: 'string' },
      model: { type: 'string' },
      dev: { type: 'string', default: 'current' },
      out: { type: 'string', default: 'replay-report.json' },
      expected: { type: 'string' },
      'ticket-map': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.input || !values.workspace || !values.owner)
    throw new Error(`--input, --workspace and --owner are required\n${usage}`);
  const dev = devModes.find((mode) => mode === values.dev);
  if (!dev) throw new Error(`--dev must be one of ${devModes.join(', ')}`);
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0))
    throw new Error('--limit must be a positive integer');
  const messages = parseReplayInput(await readJson(values.input));
  const labels = values.expected
    ? parseExpected(await readJson(values.expected))
    : undefined;
  const map = values['ticket-map']
    ? parseTicketMap(await readJson(values['ticket-map']))
    : undefined;
  const out = resolve(values.out);
  const base = out.replace(/\.json$/u, '');
  // Completed entries survive a crashed or killed run; the report replaces them.
  const partial = `${base}.partial.jsonl`;
  await writeFile(partial, '');
  const report = await runReplay({
    source: resolve(values.workspace),
    owner: values.owner,
    messages,
    dev: dev satisfies DevMode,
    agent: values.agent,
    model: values.model,
    range: {
      root: values.root,
      from: values.from,
      to: values.to,
      limit,
    },
    plugins: defaultRegistry().plugins,
    progress: (line) => console.error(line),
    onEntry: (entry) => appendFile(partial, JSON.stringify(entry) + '\n'),
  });
  if (labels)
    report.comparison = compareExpected(
      report.messages,
      report.tickets,
      labels,
      map,
    );
  const markdown = `${base}.md`;
  await writeFile(out, JSON.stringify(report, null, 2) + '\n');
  await writeFile(markdown, renderMarkdown(report));
  await rm(partial);
  console.log(`Report: ${out}\nSummary: ${markdown}`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  // Full message, cause chain and stack; the replay handles no secrets itself.
  console.error(inspect(error, { depth: 10 }));
  process.exitCode = 1;
});
