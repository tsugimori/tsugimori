import { randomUUID } from 'node:crypto';
import {
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import type { UpdateHealthFailure } from './protocol.ts';

export type Slot = 'a' | 'b';

export interface SwitchState {
  approvalId: string;
  backup: string;
  database: string;
  deadline: number;
  from: Slot;
  fromSha: string;
  healthFailure?: UpdateHealthFailure;
  phase: 'switching' | 'rolling_back';
  // Raw launcher diagnostics from the installed bootloader.
  reason?: string;
  to: Slot;
  toSha: string;
}

export function isSha(value: string) {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

export async function readOptional<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
}

export async function readSwitch(
  path: string,
): Promise<SwitchState | undefined> {
  const source = await readOptional(() => readFile(path, 'utf8'));
  if (source === undefined) return;
  const state = JSON.parse(source) as SwitchState | null;
  if (
    !state ||
    (state.from !== 'a' && state.from !== 'b') ||
    (state.to !== 'a' && state.to !== 'b') ||
    state.from === state.to ||
    !isSha(state.fromSha) ||
    !isSha(state.toSha) ||
    typeof state.approvalId !== 'string' ||
    typeof state.backup !== 'string' ||
    !isAbsolute(state.backup) ||
    typeof state.database !== 'string' ||
    !isAbsolute(state.database) ||
    !Number.isFinite(state.deadline) ||
    (state.phase !== 'switching' && state.phase !== 'rolling_back')
  )
    throw new SyntaxError('Invalid switch record');
  return state;
}

export async function atomicWrite(path: string, value: string) {
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, value, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function currentSlot(app: string): Promise<Slot> {
  const path = await realpath(join(app, 'current'));
  for (const slot of ['a', 'b'] as const) {
    if (path === join(app, 'slots', slot)) return slot;
  }
  throw new Error('app/current must point to slots/a or slots/b');
}

export async function activate(app: string, slot: Slot) {
  const target = join('slots', slot);
  if ((await realpath(join(app, target))) !== join(app, target))
    throw new Error('Invalid slot: ' + slot);
  const pointer = join(app, '.current-' + randomUUID());
  try {
    await symlink(target, pointer);
    await rename(pointer, join(app, 'current'));
  } finally {
    await rm(pointer, { force: true });
  }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
