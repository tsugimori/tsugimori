import type { CheckContext } from '@tsugimori/plugin-sdk';

import { readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

import type { CheckReport } from './checks.ts';

/** The user unit that `install.sh` writes. */
export function installerUnit(home = homedir()) {
  return join(home, '.config', 'systemd', 'user', 'tsugimori.service');
}

async function output(ctx: CheckContext, command: [string, ...string[]]) {
  const result = await ctx
    .runCommand(command, { timeoutMs: 5_000 })
    .catch(() => undefined);
  // `systemctl is-enabled` prints the state and exits 1 when it is not enabled.
  return result?.stdout.trim().split('\n')[0] || undefined;
}

/**
 * Verifies the service steps of `install.sh`: its user unit is enabled and
 * the service user has linger on, so the gateway starts at boot. Runs only
 * where the installer's unit starts the bootloader next to this workspace;
 * an install with `--no-service` has no unit.
 */
export async function installerChecks(
  ctx: CheckContext,
  unit = installerUnit(),
): Promise<CheckReport[]> {
  if (ctx.platform !== 'linux') return [];
  const bootloader = resolve(ctx.workspace, '..', 'bootloader.mjs');
  const text = await readFile(unit, 'utf8').catch(() => '');
  if (!text.includes(bootloader)) return [];
  const user = userInfo().username;
  const [enabled, linger] = await Promise.all([
    output(ctx, ['systemctl', '--user', 'is-enabled', 'tsugimori.service']),
    output(ctx, ['loginctl', 'show-user', user, '-p', 'Linger']),
  ]);
  const serviceOk = enabled === 'enabled';
  const lingerOk = linger === 'Linger=yes';
  return [
    {
      target: 'core',
      id: 'service',
      title: 'Gateway service',
      status: serviceOk ? 'ok' : 'fail',
      detail: serviceOk
        ? 'tsugimori.service is enabled.'
        : `tsugimori.service is not enabled (${enabled || 'unknown'}), so the gateway does not start with the user manager.`,
      ...(!serviceOk && {
        fix: {
          command: [
            'systemctl',
            '--user',
            'enable',
            '--now',
            'tsugimori.service',
          ],
        },
      }),
      localized: {
        'zh-TW': {
          title: 'Gateway 服務',
          detail: serviceOk
            ? 'tsugimori.service 已啟用。'
            : `tsugimori.service 未啟用（${enabled || '未知'}），gateway 不會隨使用者服務管理員啟動。`,
        },
      },
    },
    {
      target: 'core',
      id: 'linger',
      title: 'Linger',
      status: lingerOk ? 'ok' : 'fail',
      detail: lingerOk
        ? `Linger is on for ${user}.`
        : `Linger is off for ${user}, so the gateway stops at logout and does not start at boot.`,
      ...(!lingerOk && {
        fix: {
          command: [
            ...(process.getuid?.() === 0 ? [] : ['sudo']),
            'loginctl',
            'enable-linger',
            user,
          ],
          sudo: process.getuid?.() !== 0,
        },
      }),
      localized: {
        'zh-TW': {
          title: 'Linger',
          detail: lingerOk
            ? `${user} 已開啟 linger。`
            : `${user} 未開啟 linger，gateway 會在登出時停止，開機時也不會啟動。`,
        },
      },
    },
  ];
}
