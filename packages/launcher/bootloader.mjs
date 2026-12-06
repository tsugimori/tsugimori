import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { constants } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = dirname(fileURLToPath(import.meta.url));
const detached = process.platform !== 'win32';
let child;
let stopping = false;
function stop(signal) {
  stopping = true;
  child?.kill(signal);
}

function killTree(running) {
  // A forcibly stopped launcher cannot reap its gateway.
  if (!running.pid) return;
  try {
    process.kill(detached ? -running.pid : running.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
async function boot() {
  const string = { type: 'string' };
  const { values } = parseArgs({
    options: { app: string, workspace: string, branch: string, remote: string },
  });
  const app = fs.realpathSync(resolve(values.app ?? join(root, 'app')));
  const workspace = resolve(values.workspace ?? join(root, 'ws'));
  const current = join(app, 'current');
  const handoff = join(app, 'switch.json');
  const flags = ['--app', app, '--workspace', workspace, '--root', root];
  for (const name of ['branch', 'remote']) {
    if (values[name] !== undefined) flags.push('--' + name, values[name]);
  }
  function slot() {
    try {
      const path = fs.realpathSync(current);
      return ['a', 'b'].find((name) => path === join(app, 'slots', name));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error;
    }
  }
  function readSwitch() {
    try {
      return JSON.parse(fs.readFileSync(handoff, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError))
        throw error;
    }
  }
  function rollback(state, reason) {
    if (state.from !== 'a' && state.from !== 'b')
      throw new Error('Invalid rollback slot');
    const target = join('slots', state.from);
    if (fs.realpathSync(join(app, target)) !== join(app, target))
      throw new Error('Invalid rollback slot path');
    const pointer = join(app, '.current-' + randomUUID());
    const temp = handoff + '.' + randomUUID();
    try {
      fs.symlinkSync(target, pointer);
      const record = JSON.stringify({
        ...state,
        phase: 'rolling_back',
        reason,
      });
      fs.writeFileSync(temp, record, { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(pointer, current);
      fs.renameSync(temp, handoff);
    } finally {
      fs.rmSync(pointer, { force: true });
      fs.rmSync(temp, { force: true });
    }
  }
  while (!stopping) {
    const active = slot();
    if (!active) throw new Error(current + ' must point to slots/a or slots/b');
    const state = readSwitch();
    const entry = join(app, 'slots', active, 'packages/launcher/dist/main.js');
    const running = spawn(process.execPath, [entry, ...flags], {
      stdio: 'inherit',
      detached,
    });
    child = running;
    let deadlineTimer;
    let killTimer;
    let deadlineError;
    let timedOut = false;
    if (state?.phase === 'switching' && Number.isFinite(state.deadline)) {
      const deadline = () => {
        if (stopping) return;
        try {
          const pending = readSwitch();
          if (
            pending?.phase !== 'switching' ||
            pending.approvalId !== state.approvalId
          )
            return;
          timedOut = true;
        } catch (error) {
          deadlineError = error;
        }
        running.kill('SIGTERM');
        killTimer = setTimeout(() => killTree(running), 30_000);
      };
      deadlineTimer = setTimeout(
        deadline,
        Math.max(0, state.deadline - Date.now()),
      );
    }
    const { code, signal } = await new Promise((done) => {
      running.once('error', (error) => {
        // console.error prints the stack and every cause.
        console.error('Bootloader: launcher failed to start:', error);
        done({ code: 1 });
      });
      running.once('exit', (code, signal) => done({ code, signal }));
    });
    child = undefined;
    clearTimeout(deadlineTimer);
    clearTimeout(killTimer);
    if (stopping || (code !== 0 && code !== 75) || timedOut) killTree(running);
    if (stopping) return 0;
    if (deadlineError) throw deadlineError;
    if (code === 75 && !timedOut) continue;
    if (code !== 0 || timedOut) {
      const pending = readSwitch();
      if (pending?.phase === 'switching' && slot() === pending.to) {
        const reason = timedOut
          ? 'launcher exceeded the switch deadline'
          : 'launcher exited with ' + (code ?? signal);
        rollback(pending, reason);
        continue;
      }
    }
    return code ?? 128 + constants.signals[signal];
  }
  return 0;
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
try {
  process.exitCode = await boot();
} catch (error) {
  console.error('Bootloader:', error);
  process.exitCode = stopping ? 0 : 1;
}
