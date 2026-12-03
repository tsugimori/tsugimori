import { join, resolve } from 'node:path';

import {
  defaultUpdateBranch,
  listenForUpdates,
  updateDirectory,
  updateRequest,
} from './local.ts';
import { command, Releases } from './releases.ts';
import { Updater } from './updater.ts';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(name + ' is required');
  return value;
}

const workspace = resolve(required('TSUGIMORI_UPDATE_WORKSPACE'));
const app = resolve(required('TSUGIMORI_UPDATE_APP'));
const repository = resolve(required('TSUGIMORI_UPDATE_REPOSITORY'));
const remote = process.env.TSUGIMORI_UPDATE_REMOTE ?? 'origin';
const branch = process.env.TSUGIMORI_UPDATE_BRANCH ?? defaultUpdateBranch;
const unit = process.env.TSUGIMORI_UPDATE_UNIT ?? 'tsugimori.service';
if (!/^[\w@.-]+\.service$/.test(unit) || unit.startsWith('-'))
  throw new Error('Invalid gateway systemd unit name');

const directory = await updateDirectory(workspace);
const updater = new Updater({
  backups: join(workspace, 'data', 'backups'),
  directory,
  gateway: {
    approval: (id) =>
      updateRequest(directory, 'gateway', '/approval/status', { id }),
    drain: (id, sha) =>
      updateRequest(directory, 'gateway', '/drain', { id, sha }),
    propose: (proposal) =>
      updateRequest(
        directory,
        'gateway',
        '/approval',
        proposal,
        AbortSignal.timeout(120_000),
      ),
    report: (requesterTask, text, approvalId) =>
      updateRequest(
        directory,
        'gateway',
        '/report',
        { requesterTask, text, approvalId },
        AbortSignal.timeout(30_000),
      ),
    resume: () => updateRequest(directory, 'gateway', '/resume', undefined),
    status: (signal) =>
      updateRequest(directory, 'gateway', '/admin/status', undefined, signal),
  },
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
  releases: new Releases(app, repository, remote, branch),
  service: {
    active: async (signal) => {
      await command(
        '/usr/bin/systemctl',
        ['is-active', '--quiet', unit],
        undefined,
        { signal },
      );
      return true;
    },
    logs: () =>
      command(
        '/usr/bin/journalctl',
        ['--no-pager', '-u', unit, '-n', '15', '-o', 'cat'],
        undefined,
        {
          capture: true,
          signal: AbortSignal.timeout(5_000),
        },
      ),
    start: async (signal = AbortSignal.timeout(120_000)) => {
      await command(
        '/usr/bin/sudo',
        ['-n', '/usr/bin/systemctl', 'start', unit],
        undefined,
        { signal },
      );
    },
    stop: async () => {
      await command(
        '/usr/bin/sudo',
        ['-n', '/usr/bin/systemctl', 'stop', unit],
        undefined,
        { signal: AbortSignal.timeout(120_000) },
      );
    },
  },
});
const close = await listenForUpdates(directory, 'updater', {
  '/check': ({ requesterTask }) => {
    void updater.check(requesterTask);
    return { status: 'checking' };
  },
});
void updater.recover();

const stopping = Promise.withResolvers<void>();
process.once('SIGTERM', stopping.resolve);
process.once('SIGINT', stopping.resolve);
await stopping.promise;
await close();
