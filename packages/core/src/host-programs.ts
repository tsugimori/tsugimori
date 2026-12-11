import type { HostProgram } from '@tsugimori/plugin-sdk';

import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, resolve } from 'node:path';

import type { CheckReport } from './checks.ts';

import { systemMessages } from './system-messages.ts';

/**
 * Programs that the gateway packages outside plugins (core, egress, the
 * launcher, the CLI, and the plugin SDK) run from the host's PATH. The
 * installer's planner installs the required ones (system-setup.ts), and a
 * test keeps both lists in line with the programs the code spawns.
 */
export const coreHostPrograms: readonly HostProgram[] = [
  {
    program: 'git',
    debian: 'git',
    required: true,
    installUrl: 'https://git-scm.com/downloads',
    features: [
      {
        en: 'workspace version recording, projects, and self-update',
        'zh-TW': '工作區版本紀錄、專案和自動更新',
      },
    ],
  },
  {
    program: 'ffmpeg',
    debian: 'ffmpeg',
    required: true,
    installUrl: 'https://ffmpeg.org/download.html',
    features: [
      { en: 'send.audio conversion', 'zh-TW': 'send.audio 轉檔' },
      {
        en: 'web.media frames and clips',
        'zh-TW': 'web.media 影格與片段',
      },
      {
        en: 'web.download image previews',
        'zh-TW': 'web.download 圖片預覽',
      },
      {
        en: 'converting received images for the model',
        'zh-TW': '把收到的圖片轉給模型',
      },
      { en: 'sticker indexing', 'zh-TW': '貼圖索引' },
      {
        en: 'media previews, such as LINE videos',
        'zh-TW': '媒體預覽，例如 LINE 影片',
      },
    ],
  },
  {
    program: 'gh',
    debian: 'gh',
    packages: { pacman: 'github-cli' },
    required: false,
    installUrl: 'https://cli.github.com/',
    features: [
      {
        en: "sharing the host's gh login with runners",
        'zh-TW': '與 runner 共用主機的 gh 登入',
      },
    ],
  },
];

/** The full path of an executable file named `program` on PATH, if any. */
export async function findProgram(program: string, pathEnv = process.env.PATH) {
  const executable = process.platform === 'win32' ? `${program}.exe` : program;
  if (!pathEnv) return;
  for (const entry of pathEnv.split(delimiter)) {
    if (!entry) continue;
    const path = resolve(entry, executable);
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' ||
          error.code === 'ENOTDIR' ||
          error.code === 'EACCES')
      ))
        throw error;
    }
  }
}

/**
 * One doctor line per declared program, skipping programs that another check
 * of the same reports already covers under the Debian package name as its ID
 * (such as `git` or `bubblewrap`). A missing program never disables a
 * capability; the features that need it say so when they run.
 */
export async function hostProgramReports(
  programs: readonly HostProgram[],
  target: string,
  covered: readonly Pick<CheckReport, 'id'>[] = [],
  find: (program: string) => Promise<string | undefined> = findProgram,
): Promise<CheckReport[]> {
  const en = systemMessages('en').hostPrograms;
  const zh = systemMessages('zh-TW').hostPrograms;
  const reports = await Promise.all(
    programs
      .filter(({ debian }) => !covered.some(({ id }) => id === debian))
      .map(async (declaration): Promise<CheckReport> => {
        const { debian, features, installUrl, program, required } = declaration;
        const path = await find(program);
        const base = {
          id: debian,
          target,
          title: en.doctorTitle(program),
          // An empty list keeps a missing program from turning anything off.
          capabilities: [],
        };
        if (path)
          return {
            ...base,
            status: 'ok',
            detail: en.doctorFound(path),
            localized: {
              'zh-TW': {
                title: zh.doctorTitle(program),
                detail: zh.doctorFound(path),
              },
            },
          };
        return {
          ...base,
          status: required ? 'fail' : 'warn',
          detail: en.doctorMissing(
            required,
            features.map((feature) => feature.en),
          ),
          fix: { hint: en.doctorHint(program, installUrl) },
          localized: {
            'zh-TW': {
              title: zh.doctorTitle(program),
              detail: zh.doctorMissing(
                required,
                features.map((feature) => feature['zh-TW']),
              ),
              hint: zh.doctorHint(program, installUrl),
            },
          },
          hostProgram: declaration,
        };
      }),
  );
  return reports;
}
