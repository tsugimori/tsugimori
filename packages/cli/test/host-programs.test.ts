import { coreHostPrograms, installerPackages } from '@tsugimori/core';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { defaultRegistry } from '../src/index.ts';

type HostProgram = (typeof coreHostPrograms)[number];

const root = fileURLToPath(new URL('../../..', import.meta.url));

/**
 * Programs the gateway runs that are not host programs to declare: the base
 * system of every supported host, package managers that the installer and
 * doctor detect, and runtimes that the installer or a plugin manages.
 */
const notHostPrograms: Record<string, string> = {
  awk: 'base system; the installer reads subordinate IDs with it',
  'apt-get': 'package manager detection',
  brew: 'package manager detection',
  corepack: 'ships with the private Node.js runtime that install.sh installs',
  dnf: 'package manager detection',
  'dpkg-query': 'base system of Debian hosts; only asks which packages exist',
  pacman: 'package manager detection',
  rpm: 'base system of RPM hosts; only asks which packages exist',
  sh: 'base system',
  sudo: 'only runs the install commands the owner confirms',
  systemctl: 'only probes the systemd user manager; callers handle its absence',
  tar: 'base system',
};

/**
 * Calls whose program is not a string literal. Each one names the programs
 * it runs, which must be declared, or explains why none are host programs:
 * commands from configuration (the browser route tunnel, the Codex
 * `command` option, Selkies children), managed binaries, Node itself, and
 * wrappers whose callers pass literal programs that this test checks.
 */
const dynamicCalls: Record<string, { programs?: string[]; reason: string }> = {
  'packages/cli/src/setup.ts: command': {
    reason: 'runs the install commands that the planner and plugins build',
  },
  'packages/plugin-sdk/src/claude-cli.ts: command': {
    programs: ['tar'],
    reason:
      'unpacks a downloaded Claude CLI package, then runs that binary for its version',
  },
  'packages/core/src/checks.ts: command': {
    reason: 'commandWorks wrapper; its callers pass literal programs',
  },
  'packages/core/src/commands.ts: command': {
    reason: 'runCommand wrapper; its callers pass literal programs',
  },
  'packages/core/src/media.ts: command': {
    programs: ['ffmpeg'],
    reason: 'the ffmpeg path from findFfmpeg',
  },
  'packages/core/src/setup.ts: command': {
    reason: 'runs the fix commands that checks report',
  },
  'packages/core/src/system-setup.ts: bin': {
    programs: ['sudo', 'sh'],
    reason: 'the installer runs the package command through sudo and sh',
  },
  'packages/core/src/system-setup.ts: command': {
    reason: 'available() wrapper; its callers pass literal programs',
  },
  'packages/core/src/system-setup.ts: executable': {
    programs: ['apt-get', 'dnf', 'pacman', 'brew'],
    reason:
      'package manager detection; the installer probes are checked by the next test',
  },
  'packages/core/src/system-setup.ts: query': {
    programs: ['dpkg-query', 'rpm'],
    reason: 'asks the package database which Chromium libraries exist',
  },
  'packages/egress/src/route-tunnel.ts: executable': {
    reason: 'the browser route tunnel command from configuration',
  },
  'packages/egress/src/web-media-files.ts: command': {
    programs: ['ffmpeg'],
    reason: 'the ffmpeg path that web.media passes in',
  },
  'packages/launcher/src/releases.ts: program': {
    programs: ['git', 'corepack'],
    reason: 'the launcher’s command wrapper for Git and Corepack',
  },
  'packages/plugin-sdk/src/sandbox-worker.ts: command': {
    reason: 'the sandbox command that the exec backend plugin passes in',
  },
  'plugins/agent-claude-sdk/src/setup.ts: bundled': {
    reason: 'the Claude CLI bundled with the Agent SDK dependency',
  },
  'plugins/agent-claude-sdk/src/setup.ts: cli': {
    reason: 'the Claude CLI bundled with the Agent SDK dependency',
  },
  'plugins/agent-codex/src/index.ts: command': {
    reason: 'the Codex command option, by default the managed Codex',
  },
  'plugins/agent-codex/src/install.ts: binary': {
    reason: 'the Codex binary that the plugin installs',
  },
  'plugins/agent-codex/src/setup.ts: argv': {
    reason: 'the Codex command option, by default the managed Codex',
  },
  'plugins/bitwarden/src/client.ts: binary': {
    reason: 'the Bitwarden CLI that the plugin installs',
  },
  'plugins/browser-chromium/src/install.ts: ...dependencies': {
    reason: 'the Chromium system library install command',
  },
  'plugins/browser-chromium/src/install.ts: command': {
    reason: 'the Playwright and system package install commands',
  },
  'plugins/exec-local-sandbox/src/index.ts: argv': {
    reason: 'available() wrapper; its callers pass literal programs',
  },
  "plugins/exec-local-sandbox/src/index.ts: this.#deps.command ?? 'bwrap'": {
    programs: ['bwrap'],
    reason: 'bubblewrap, replaceable in tests',
  },
  'plugins/exec-podman/src/client.ts: args: readonly string[]': {
    reason: 'a method signature, not a call',
  },
  'plugins/handoff-selkies/src/child.ts: command[0]': {
    reason: 'the Selkies display and streaming children it installs',
  },
  'plugins/handoff-selkies/src/install.ts: command': {
    reason: 'the Selkies system package and pip install commands',
  },
  'plugins/handoff-selkies/src/install.ts: executable': {
    reason: 'the Selkies binary that the plugin installs',
  },
  'plugins/tunnel-cloudflare/src/quick-worker.ts: command': {
    programs: ['cloudflared'],
    reason: 'the cloudflared argv that quick.ts passes to the worker',
  },
  'plugins/yt-dlp/src/extract.ts: path': {
    reason: 'the yt-dlp binary that the plugin installs',
  },
};

function sources(dir: string, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== 'node_modules') sources(path, out);
    } else if (/\.(?:ts|mjs)$/.test(name) && !/\.(?:test|d)\.ts$/.test(name))
      out.push(path);
  }
  return out;
}

/** The program argument of every call that starts a process. */
function spawnedPrograms(text: string) {
  const names = new Set<string>();
  for (const [, list] of text.matchAll(
    /import\s*\{([^}]*)\}\s*from\s*['"]node:child_process['"]/g,
  ))
    for (const part of list!.split(',')) {
      const [name, alias] = part.trim().split(/\s+as\s+/);
      if (/^(?:spawn|spawnSync|execFile|execFileSync)$/.test(name!))
        names.add(alias ?? name!);
    }
  for (const [, alias, name] of text.matchAll(
    /(?:const|let)\s+(\w+)\s*=\s*promisify\((\w+)\)/g,
  ))
    if (names.has(name!)) names.add(alias!);
  const args: string[] = [];
  const calls = [
    ...[...names].map(
      (name) => new RegExp(`(?<![\\w.#])${name}\\(\\s*([^,)]+)`, 'g'),
    ),
    /promisify\((?:execFile|spawn)\)\(\s*([^,)]+)/g,
    /\?\? spawn\)\(\s*([^,)]+(?:\?\?\s*'[^']*')?)/g,
    // The check context's command runner and the helpers built on it.
    /(?:runCommand|commandWorks\(\s*\w+,|available\((?:\s*ctx,)?)\(?\s*\[\s*([^,\]]+)/g,
    /runCommand\(\s*(?!\[)([\w.#]+)/g,
  ];
  for (const pattern of calls)
    for (const [, arg] of text.matchAll(pattern)) args.push(arg!.trim());
  return args;
}

const registry = defaultRegistry();
const groups = [
  ...readdirSync(join(root, 'packages'))
    .filter((name) => name !== 'runner')
    .map((name) => ({
      dir: join(root, 'packages', name),
      name: 'core',
      declared: coreHostPrograms,
    })),
  ...readdirSync(join(root, 'plugins')).map((name) => ({
    dir: join(root, 'plugins', name),
    name,
    declared:
      registry.plugins.find((plugin) => plugin.name === name)?.hostPrograms ??
      [],
  })),
];

test('every program the gateway packages spawn is declared as a host program', () => {
  const used = new Set<string>();
  const problems: string[] = [];
  for (const { dir, name, declared } of groups) {
    const files = [
      ...(statSync(join(dir, 'src'), { throwIfNoEntry: false })
        ? sources(join(dir, 'src'))
        : []),
      ...readdirSync(dir)
        .filter((file) => file.endsWith('.mjs'))
        .map((file) => join(dir, file)),
    ];
    for (const file of files) {
      const path = relative(root, file);
      for (const arg of spawnedPrograms(readFileSync(file, 'utf8'))) {
        if (arg === 'process.execPath') continue;
        const literal = /^'([^']+)'$/.exec(arg)?.[1];
        let programs = literal ? [literal] : [];
        if (!literal) {
          const key = `${path}: ${arg}`;
          const entry = dynamicCalls[key];
          if (!entry) {
            problems.push(`${key}: add it to dynamicCalls with a reason`);
            continue;
          }
          used.add(key);
          programs = entry.programs ?? [];
        }
        for (const program of programs)
          if (
            !Object.hasOwn(notHostPrograms, program) &&
            !declared.some((item) => item.program === program)
          )
            problems.push(
              `${path} runs ${program}, which ${name === 'core' ? 'coreHostPrograms' : `the ${name} plugin's hostPrograms`} must declare`,
            );
      }
    }
  }
  for (const key of Object.keys(dynamicCalls))
    if (!used.has(key)) problems.push(`${key}: stale dynamicCalls entry`);
  assert.deepEqual(problems, []);
});

test('the installer installs exactly the required host programs of core and the bundled plugins', () => {
  const declared = [
    ...coreHostPrograms,
    ...registry.plugins.flatMap((plugin) => plugin.hostPrograms ?? []),
  ];
  const required = (items: readonly HostProgram[]) =>
    items
      .filter((item) => item.required)
      .map((item) => item.debian)
      .sort();
  const planned = [
    installerPackages.git,
    installerPackages.ffmpeg,
    installerPackages.bubblewrap,
    ...installerPackages.podman,
  ];
  assert.deepEqual(planned.map(({ name }) => name).sort(), required(declared));
  // The installer probes the same executable that the declaration names.
  for (const { name, probe } of planned) {
    const program = declared.find((item) => item.debian === name)!.program;
    assert.ok(
      probe[0] === program || probe.join(' ').endsWith(`command -v ${program}`),
      `${name} probe ${probe.join(' ')} does not run ${program}`,
    );
  }
});

test('the spawn scan finds literal and dynamic programs', () => {
  assert.deepEqual(
    spawnedPrograms(
      [
        "import { execFile, spawn as start } from 'node:child_process';",
        "start('ffmpeg', []);",
        'const run = promisify(execFile);',
        'await run(binary, []);',
        "await ctx.runCommand(['yt-dlp', '--version']);",
      ].join('\n'),
    ),
    ["'ffmpeg'", 'binary', "'yt-dlp'"],
  );
});
