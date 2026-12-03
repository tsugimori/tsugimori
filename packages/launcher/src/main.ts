import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { Launcher } from './launcher.ts';
import { errorMessage } from './state.ts';

const { values } = parseArgs({
  options: {
    app: { type: 'string' },
    workspace: { type: 'string' },
    root: { type: 'string' },
    branch: { type: 'string', default: 'main' },
    remote: { type: 'string', default: 'origin' },
  },
});
const { app, workspace, root, branch, remote } = values;
if (!app || !workspace || !root)
  throw new Error('Launcher requires --app, --workspace and --root');

const stopping = new AbortController();
const stop = () => stopping.abort();
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
try {
  process.exitCode = await new Launcher({
    app: await realpath(app),
    workspace: resolve(workspace),
    root: resolve(root),
    branch,
    remote,
    signal: stopping.signal,
  }).run();
} catch (error) {
  if (!stopping.signal.aborted) {
    console.error('Launcher: ' + errorMessage(error));
    process.exitCode = 1;
  }
} finally {
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
}
