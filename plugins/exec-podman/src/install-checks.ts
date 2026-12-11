import type { CheckContext, CheckItem } from '@tsugimori/plugin-sdk';

import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

export const userBusHint = {
  en: 'The user D-Bus socket is missing, so Podman cannot reach systemd. Run `systemctl --user start dbus.socket`, then check again.',
  'zh-TW':
    '使用者 D-Bus socket 不存在，Podman 無法連上 systemd。請執行 `systemctl --user start dbus.socket` 後再檢查一次。',
};

/**
 * Installing Podman can bring in the user D-Bus socket after the user's
 * systemd manager started, and crun then fails with an authentication error.
 */
export function userBusMissing() {
  const runtime = process.env.XDG_RUNTIME_DIR;
  return Boolean(runtime) && !existsSync(join(runtime!, 'bus'));
}

// The range the installer adds when the service user has none.
const subidRange = '100000-165535';

type Runner = CheckContext['runCommand'];

async function succeeds(runCommand: Runner, command: [string, ...string[]]) {
  const result = await runCommand(command, { timeoutMs: 10_000 }).catch(
    () => undefined,
  );
  return result?.exitCode === 0;
}

function item(
  id: string,
  title: string,
  zhTitle: string,
  ok: boolean,
  text: { fail: string; ok: string; zhFail: string; zhOk: string },
  fix: { command?: string[]; hint: { en: string; 'zh-TW': string } },
  missing: 'fail' | 'warn' = 'fail',
): CheckItem {
  return {
    id,
    title,
    status: ok ? 'ok' : missing,
    detail: ok ? text.ok : text.fail,
    ...(!ok && {
      fix: {
        ...(fix.command && {
          command: fix.command,
          sudo: fix.command[0] === 'sudo',
        }),
        hint: fix.hint.en,
      },
    }),
    localized: {
      'zh-TW': {
        title: zhTitle,
        detail: ok ? text.zhOk : text.zhFail,
        ...(!ok && { hint: fix.hint['zh-TW'] }),
      },
    },
    // A warning must not make the backend unusable.
    ...(!ok && missing === 'fail' && { capabilities: ['exec'] }),
  };
}

/**
 * Verifies what the installer set up for rootless Podman besides Podman
 * itself: newuidmap, passt, the service user's subordinate ID ranges, and the
 * user D-Bus socket. The sandbox runs and builds every container with
 * `--network=none`, which Podman starts without pasta, so a missing passt is
 * only a warning.
 */
export async function installChecks(runCommand: Runner): Promise<CheckItem[]> {
  const { uid, username } = userInfo();
  const subid = (file: string) =>
    succeeds(runCommand, [
      'awk',
      '-F:',
      '-v',
      `user=${username}`,
      '-v',
      `uid=${uid}`,
      '$1 == user || $1 == uid { found = 1; exit } END { exit !found }',
      file,
    ]);
  const runtime = process.env.XDG_RUNTIME_DIR;
  const [uidmap, passt, subuid, subgid, busUnit] = await Promise.all([
    succeeds(runCommand, ['sh', '-c', 'command -v newuidmap']),
    succeeds(runCommand, ['passt', '--version']),
    subid('/etc/subuid'),
    subid('/etc/subgid'),
    // The installer starts the socket only where the user manager has one.
    runtime && !existsSync(join(runtime, 'bus'))
      ? succeeds(runCommand, ['systemctl', '--user', 'cat', 'dbus.socket'])
      : false,
  ]);
  const missing = [
    ...(subuid ? [] : ['subuid']),
    ...(subgid ? [] : ['subgid']),
  ];
  return [
    item(
      'uidmap',
      'newuidmap',
      'newuidmap',
      uidmap,
      {
        ok: 'newuidmap is installed.',
        fail: 'newuidmap is missing, so rootless Podman cannot map user IDs.',
        zhOk: '已安裝 newuidmap。',
        zhFail: '找不到 newuidmap，無根權限 Podman 無法對應使用者 ID。',
      },
      {
        hint: {
          en: 'Install uidmap (shadow-utils on dnf).',
          'zh-TW': '請安裝 uidmap（dnf 為 shadow-utils）。',
        },
      },
    ),
    item(
      'passt',
      'passt',
      'passt',
      passt,
      {
        ok: 'passt is installed.',
        fail: 'passt is missing. The sandbox runs without it, but Podman containers with a network cannot start.',
        zhOk: '已安裝 passt。',
        zhFail:
          '找不到 passt。沙箱不需要它也能執行，但有網路的 Podman 容器無法啟動。',
      },
      {
        hint: {
          en: 'Install passt.',
          'zh-TW': '請安裝 passt。',
        },
      },
      'warn',
    ),
    item(
      'subids',
      'Subordinate IDs',
      '從屬 ID',
      !missing.length,
      {
        ok: `${username} has subordinate UID and GID ranges.`,
        fail: `${username} has no range in ${missing.map((name) => '/etc/' + name).join(' and ')}.`,
        zhOk: `${username} 已有從屬 UID 與 GID 範圍。`,
        zhFail: `${username} 在 ${missing.map((name) => '/etc/' + name).join(' 和 ')} 沒有範圍。`,
      },
      {
        command: [
          ...(uid === 0 ? [] : ['sudo']),
          'usermod',
          ...missing.flatMap((name) => [`--add-${name}s`, subidRange]),
          '--',
          username,
        ],
        hint: {
          en: 'Add a subordinate ID range for the gateway service user.',
          'zh-TW': '請為 gateway 服務使用者加入從屬 ID 範圍。',
        },
      },
    ),
    item(
      'user-bus',
      'User D-Bus socket',
      '使用者 D-Bus socket',
      !busUnit,
      {
        ok: 'The user D-Bus socket is running or not needed.',
        fail: 'The user D-Bus socket is not running, so crun cannot reach systemd.',
        zhOk: '使用者 D-Bus socket 已在執行，或不需要。',
        zhFail: '使用者 D-Bus socket 沒有執行，crun 無法連上 systemd。',
      },
      {
        command: ['systemctl', '--user', 'start', 'dbus.socket'],
        hint: userBusHint,
      },
    ),
  ];
}
