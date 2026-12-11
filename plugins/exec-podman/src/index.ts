import type {
  CheckItem,
  SandboxBackend,
  SandboxEnvironment,
  SandboxImageSpec,
  SandboxRun,
  SandboxSpec,
} from '@tsugimori/plugin-sdk';

import {
  chatConfigDirectory,
  definePlugin,
  ensureChatConfigDirectory,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import {
  createRelay,
  existing,
  inside,
  referenceMount,
  workerFile,
} from '@tsugimori/plugin-sdk/sandbox-local';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { PodmanClient } from './client.ts';
import {
  ImageBuildFailure,
  imagePattern,
  nodePath,
  PodmanImages,
  proxyPort,
  proxyVariables,
  socketPath,
  workerPath,
} from './images.ts';

const sandboxRoot = '/workspace';
const previews = '/run/tsugimori-previews';
const messages = {
  en: {
    workdir: 'Expected exactly one canonical chat workdir.',
    scope: 'Podman could not mount the sandbox safely.',
    command: 'Expected a command and arguments.',
    image: 'No approved sandbox image is ready.',
    run: 'Podman could not run the sandbox command.',
    read: 'Could not read the chat file.',
    write: 'Could not write the chat file.',
    size: 'Chat file exceeds 1 MiB.',
    path: 'File is outside the accessible chat workspace.',
    preview: 'The sandbox service could not start on this port.',
    endpoint: 'This port has no running service in the chat sandbox.',
    service: 'Sandbox service started.',
  },
  'zh-TW': {
    workdir: '必須提供唯一且已正規化的聊天室工作目錄。',
    scope: 'Podman 無法安全掛載沙箱。',
    command: '必須提供指令及引數。',
    image: '沙箱尚未備妥已核准的映像檔。',
    run: 'Podman 無法執行沙箱指令。',
    read: '無法讀取聊天室檔案。',
    write: '無法寫入聊天室檔案。',
    size: '聊天室檔案超過 1 MiB。',
    path: '檔案不在可存取的聊天室工作目錄內。',
    preview: '沙箱服務無法在此連接埠啟動。',
    endpoint: '此連接埠沒有正在執行的聊天室沙箱服務。',
    service: '沙箱服務已啟動。',
  },
};

function bind(source: string, destination: string, readonly = true) {
  const field = (value: string) => '"' + value.replaceAll('"', '""') + '"';
  return [
    '--mount',
    [
      'type=bind',
      field('source=' + source),
      field('destination=' + destination),
      'bind-nonrecursive',
      'ro=' + readonly,
    ].join(','),
  ];
}

async function mounts(scope: SandboxSpec, relay?: string) {
  const { workdir, denyRead, references } = scope;
  if (
    denyRead.some(
      (path) =>
        inside(path, workdir) ||
        inside(path, process.execPath) ||
        inside(path, workerFile),
    )
  )
    throw new Error('Denied sandbox mount');
  const args = [
    ...bind(workdir, sandboxRoot, false),
    ...bind(
      await ensureChatConfigDirectory(workdir),
      join(sandboxRoot, chatConfigDirectory),
    ),
    ...bind(process.execPath, nodePath),
    ...bind(workerFile, workerPath),
    ...bind('/dev/null', '/etc/resolv.conf'),
    ...(relay ? bind(relay, previews) : []),
  ];
  const identities: string[] = [];
  for (const name of ['rules', 'skills']) {
    const path = join(workdir, name);
    await mkdir(path, { recursive: true });
    if ((await realpath(path)) !== path)
      throw new Error('Nonlocal chat guidance');
    args.push(...bind(path, join(sandboxRoot, name)));
  }
  const shared = references && (await referenceMount(references, denyRead));
  if (shared) args.push(...bind(shared.path, '/references'));
  const denied = new Set(denyRead.filter((path) => inside(workdir, path)));
  async function mask(host: string, target: string) {
    const stat = await existing(host);
    if (!stat) return;
    if ((await realpath(host)) !== host) throw new Error('Nonlocal deny path');
    if (stat.isDirectory())
      args.push('--tmpfs', target + ':ro,nosuid,nodev,noexec,notmpcopyup');
    else args.push(...bind('/dev/null', target));
    identities.push(host + ':' + stat.dev + ':' + stat.ino);
  }
  for (const host of denied)
    if (![...denied].some((parent) => parent !== host && inside(parent, host)))
      await mask(host, join(sandboxRoot, relative(workdir, host)));
  if (shared)
    for (const host of shared.masks)
      await mask(host, join('/references', relative(shared.path, host)));
  return { args, key: JSON.stringify([args, identities]) };
}

interface WarmContainer {
  active: number;
  image: string;
  key: string;
  name: string;
  running: boolean;
  timer?: NodeJS.Timeout;
}

type Relay = Awaited<ReturnType<typeof createRelay>>;

export class PodmanSandbox implements SandboxBackend {
  readonly id = 'podman';
  readonly sandboxRoot = sandboxRoot;
  readonly #client = new PodmanClient();
  readonly #images = new PodmanImages(this.#client);
  readonly #environments = new Set<Environment>();

  capabilities() {
    return {
      packages: true,
      persistent: true,
      fork: false,
      network: 'proxy',
      remote: false,
    } as const;
  }

  buildImage(
    spec: SandboxImageSpec,
    options: { signal: AbortSignal; socketPath: string },
  ) {
    return this.#images.build(spec, options);
  }

  pruneImages(specs: readonly SandboxImageSpec[], leased: readonly string[]) {
    return this.#images.prune(specs, leased, async (keep) => {
      await Promise.allSettled(
        [...this.#environments].map((environment) => environment.retire(keep)),
      );
    });
  }

  async prepare(spec: SandboxSpec, signal: AbortSignal) {
    signal.throwIfAborted();
    if (
      (await realpath(spec.workdir)) !== spec.workdir ||
      spec.writable.length !== 1 ||
      spec.writable[0] !== spec.workdir
    )
      throw new ToolFailure(messages[spec.locale ?? 'en'].workdir);
    signal.throwIfAborted();
    const env = new Environment(this.#client, spec);
    this.#environments.add(env);
    return env;
  }

  run(env: Environment, run: SandboxRun) {
    this.#environments.add(env);
    return env.run(run);
  }

  async stop(env: Environment) {
    await env.stop();
    this.#environments.delete(env);
  }

  async discard(env: Environment) {
    await env.discard();
    this.#environments.delete(env);
  }
}

class Environment implements SandboxEnvironment {
  readonly #client: PodmanClient;
  readonly #scope: SandboxSpec;
  readonly #m: (typeof messages)[keyof typeof messages];
  readonly #jobs = new Map<
    AbortController,
    { done: Promise<unknown>; task?: string }
  >();
  readonly #ports = new Map<number, { closed: AbortSignal; relay: Relay }>();
  readonly #starting = new Set<number>();
  #relayDir?: string;
  #warm?: WarmContainer;
  #queue = Promise.resolve();
  #stopping?: Promise<void>;
  #discarded = false;

  constructor(client: PodmanClient, scope: SandboxSpec) {
    this.#client = client;
    this.#scope = scope;
    this.#m = messages[scope.locale ?? 'en'];
  }

  #serial<T>(action: () => Promise<T>) {
    const job = this.#queue.then(action);
    this.#queue = job.then(
      () => {},
      () => {},
    );
    return job;
  }

  #job<T>(
    task: string | undefined,
    action: (signal: AbortSignal) => Promise<T>,
    lifetime?: Promise<unknown>,
  ) {
    if (this.#stopping || this.#discarded) throw new ToolFailure(this.#m.run);
    const controller = new AbortController();
    const done = action(controller.signal);
    this.#jobs.set(controller, { task, done: lifetime ?? done });
    const cleanup = () => this.#jobs.delete(controller);
    void (lifetime ?? done).then(cleanup, cleanup);
    return done;
  }

  async stopTask(taskId: string) {
    const done = [];
    for (const [controller, job] of this.#jobs) {
      if (job.task !== taskId) continue;
      controller.abort();
      done.push(job.done);
    }
    await Promise.allSettled(done);
  }

  stop() {
    return (this.#stopping ??= (async () => {
      for (const controller of this.#jobs.keys()) controller.abort();
      await Promise.allSettled(
        [...this.#jobs.values()].map(({ done }) => done),
      );
      await this.#serial(async () => {
        if (this.#warm) await this.#removeWarm(this.#warm);
        if (this.#relayDir) {
          await rm(this.#relayDir, { force: true, recursive: true });
          this.#relayDir = undefined;
        }
      });
    })().finally(() => {
      this.#stopping = undefined;
    }));
  }

  discard() {
    this.#discarded = true;
    return this.stop();
  }

  retire(keep: ReadonlySet<string>) {
    return this.#serial(async () => {
      const warm = this.#warm;
      if (warm && !warm.active && !keep.has(warm.image))
        await this.#removeWarm(warm);
    });
  }

  async exposePort(port: number) {
    const service = this.#ports.get(port);
    if (!service || service.closed.aborted)
      throw new ToolFailure(this.#m.endpoint);
    return { ...service.relay.endpoint, closed: service.closed };
  }

  async #containerMounts(warm = false) {
    try {
      if (warm)
        this.#relayDir ??= await mkdtemp(join(tmpdir(), 'tsugimori-podman-'));
      return await mounts(this.#scope, warm ? this.#relayDir : undefined);
    } catch (error) {
      throw new ToolFailure(this.#m.scope, { cause: error });
    }
  }

  #containerArgs(mountArgs: string[]) {
    return [
      '--network=none',
      '--read-only',
      '--read-only-tmpfs=false',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,mode=1777,notmpcopyup',
      '--cap-drop=all',
      '--security-opt=no-new-privileges',
      '--userns=keep-id',
      '--http-proxy=false',
      '--unsetenv-all',
      '--pull=never',
      '--no-hosts',
      '--no-hostname',
      '--pids-limit=' + (this.#scope.limits?.pids ?? 256),
      '--memory=' + (this.#scope.limits?.memoryMiB ?? 1024) + 'm',
      '--env',
      'PATH=/opt/venv/bin:/usr/local/bin:/usr/bin:/bin',
      '--env',
      'HOME=/tmp',
      '--env',
      'TMPDIR=/tmp',
      '--env',
      'LANG=C.UTF-8',
      ...mountArgs,
    ];
  }

  #check(result: { exitCode: number | null; stderr: string }) {
    if (result.exitCode !== 0)
      throw new ToolFailure(this.#m.run + '\n' + result.stderr.trim());
  }

  async #remove(name: string) {
    this.#check(
      await this.#client.run(['rm', '--force', '--ignore', name], {
        signal: AbortSignal.timeout(20_000),
      }),
    );
  }

  async #removeWarm(warm: WarmContainer) {
    if (this.#warm !== warm) return;
    clearTimeout(warm.timer);
    await this.#remove(warm.name);
    this.#warm = undefined;
  }

  #acquire(image: string, signal: AbortSignal) {
    return this.#serial(async () => {
      signal.throwIfAborted();
      const { args, key } = await this.#containerMounts(true);
      if (this.#warm && (this.#warm.key !== key || this.#warm.image !== image))
        await this.#removeWarm(this.#warm);
      if (!this.#warm) {
        const name =
          'tsugimori-warm-' +
          createHash('sha256').update(this.#scope.workdir).digest('hex');
        try {
          this.#check(
            await this.#client.run(
              [
                'create',
                '--name',
                name,
                '--replace',
                ...this.#containerArgs(args),
                image,
                '/bin/sleep',
                'infinity',
              ],
              { signal },
            ),
          );
        } catch (error) {
          await this.#remove(name);
          throw error;
        }
        this.#warm = { image, key, name, active: 0, running: false };
      }
      const warm = this.#warm;
      clearTimeout(warm.timer);
      if (!warm.running) {
        try {
          this.#check(await this.#client.run(['start', warm.name], { signal }));
          warm.running = true;
        } catch (error) {
          await this.#removeWarm(warm);
          throw error;
        }
      }
      warm.active++;
      return warm;
    });
  }

  #release(warm: WarmContainer, terminate = false) {
    return this.#serial(async () => {
      if (this.#warm !== warm) return;
      if (terminate) return this.#removeWarm(warm);
      if (--warm.active !== 0) return;
      warm.timer = setTimeout(
        () => {
          void this.#serial(async () => {
            if (this.#warm !== warm || warm.active || !warm.running) return;
            const result = await this.#client.run(
              ['stop', '--time=1', warm.name],
              { signal: AbortSignal.timeout(20_000) },
            );
            if (result.exitCode === 0) warm.running = false;
            else await this.#removeWarm(warm);
          }).catch(() => {});
        },
        (this.#scope.idleMinutes ?? 10) * 60_000,
      ).unref();
    });
  }

  #workdir(cwd = '.') {
    const path = resolve(sandboxRoot, cwd);
    if (!inside(sandboxRoot, path)) throw new ToolFailure(this.#m.path);
    return path;
  }

  async #execute(opts: SandboxRun) {
    const { argv, network, image, stdin } = opts;
    if (!image || !imagePattern.test(image))
      throw new ToolFailure(this.#m.image);
    if (!argv[0] || argv.some((part) => part.includes('\0')))
      throw new ToolFailure(this.#m.command);
    const cwd = this.#workdir(opts.cwd);
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
    return this.#job(opts.taskId, async (lifetime) => {
      const signal = AbortSignal.any([
        lifetime,
        timeout,
        ...(opts.signal ? [opts.signal] : []),
      ]);
      if (network.mode === 'proxy' || opts.ephemeral) {
        const { args } = await this.#serial(() => this.#containerMounts());
        const name = 'tsugimori-run-' + randomUUID();
        const proxy = network.mode === 'proxy';
        const networkArgs = proxy
          ? [
              ...bind(network.socketPath, socketPath),
              ...proxyVariables.flatMap((value) => ['--env', value]),
            ]
          : [];
        try {
          return await this.#client.run(
            [
              'run',
              '--rm',
              '--interactive',
              '--name',
              name,
              '--timeout=' +
                Math.max(1, Math.ceil((opts.timeoutMs ?? 30_000) / 1000)),
              ...this.#containerArgs(args),
              ...networkArgs,
              '--workdir',
              cwd,
              '--',
              image,
              ...(proxy ? [nodePath, workerPath, 'proxy', proxyPort] : []),
              ...argv,
            ],
            { signal, stdin },
          );
        } finally {
          await this.#remove(name);
        }
      }
      const warm = await this.#acquire(image, signal);
      let terminate = false;
      try {
        const result = await this.#client.run(
          ['exec', '--interactive', '--workdir', cwd, '--', warm.name, ...argv],
          { signal, stdin },
        );
        // Container-level failures can leave a stopped or otherwise unusable session.
        terminate = result.exitCode === null || result.exitCode === 125;
        return result;
      } catch (error) {
        terminate = true;
        throw error;
      } finally {
        await this.#release(warm, terminate);
      }
    });
  }

  async run(opts: SandboxRun) {
    if (opts.backgroundPort !== undefined) {
      await this.#serve(opts, opts.backgroundPort);
      return { exitCode: null, stdout: this.#m.service, stderr: '' };
    }
    const { stdout, ...result } = await this.#execute(opts);
    return { ...result, stdout: stdout.toString('utf8') };
  }

  #path(path: string, writing = false) {
    const { workdir, denyRead } = this.#scope;
    const host = resolve(workdir, path);
    if (
      host === workdir ||
      !inside(workdir, host) ||
      denyRead.some((root) => inside(root, host)) ||
      (writing && inside(join(workdir, chatConfigDirectory), host))
    )
      throw new ToolFailure(this.#m.path);
    return join(sandboxRoot, relative(workdir, host));
  }

  async readFile(
    path: string,
    opts: Pick<SandboxRun, 'image' | 'signal' | 'taskId'> = {},
  ) {
    const result = await this.#execute({
      ...opts,
      argv: [nodePath, workerPath, 'read', this.#path(path)],
      network: { mode: 'none' },
    });
    if (result.exitCode !== 0) throw new ToolFailure(this.#m.read);
    return result.stdout;
  }

  async writeFile(
    path: string,
    stdin: Uint8Array,
    opts: Pick<SandboxRun, 'image' | 'signal' | 'taskId'> = {},
  ) {
    if (stdin.byteLength > 1024 * 1024) throw new ToolFailure(this.#m.size);
    const result = await this.#execute({
      ...opts,
      argv: [nodePath, workerPath, 'write', this.#path(path, true)],
      network: { mode: 'none' },
      stdin,
    });
    if (result.exitCode !== 0) throw new ToolFailure(this.#m.write);
  }

  async #serve(opts: SandboxRun, port: number) {
    const { image } = opts;
    if (
      !image ||
      !imagePattern.test(image) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      opts.network.mode !== 'none' ||
      opts.ephemeral ||
      this.#ports.has(port) ||
      this.#starting.has(port) ||
      this.#ports.size + this.#starting.size >= 8
    )
      throw new ToolFailure(this.#m.preview);
    const cwd = this.#workdir(opts.cwd);
    const lifetime = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    this.#starting.add(port);
    try {
      const service = this.#job(
        opts.taskId,
        async (signal) => {
          const startup = AbortSignal.any([
            signal,
            AbortSignal.timeout(opts.timeoutMs ?? 10_000),
            ...(opts.signal ? [opts.signal] : []),
          ]);
          const warm = await this.#acquire(image, startup);
          let relay: Relay | undefined;
          const closed = new AbortController();
          let started = false;
          try {
            relay = await createRelay(this.#relayDir);
            const child = this.#client.spawn([
              'exec',
              '--interactive',
              '--workdir',
              cwd,
              '--env',
              'TSUGIMORI_CONTROL=' +
                join(previews, relative(this.#relayDir!, relay.path)),
              warm.name,
              nodePath,
              workerPath,
              'serve',
              String(port),
              ...opts.argv,
            ]);
            const abort = () => child.kill('SIGKILL');
            const done = Promise.withResolvers<void>();
            child.once('close', done.resolve);
            child.once('error', done.reject);
            child.stdin.on('error', abort);
            child.stdin.end(opts.stdin);
            child.stderr.resume();
            child.stdout.once('data', () => {
              if (startup.aborted) return;
              started = true;
              this.#starting.delete(port);
              this.#ports.set(port, { relay: relay!, closed: closed.signal });
              startup.removeEventListener('abort', abort);
              ready.resolve();
            });
            child.stdout.resume();
            signal.addEventListener('abort', abort, { once: true });
            startup.addEventListener('abort', abort, { once: true });
            if (startup.aborted) abort();
            try {
              await done.promise;
            } finally {
              signal.removeEventListener('abort', abort);
              startup.removeEventListener('abort', abort);
            }
          } finally {
            if (this.#ports.get(port)?.closed === closed.signal)
              this.#ports.delete(port);
            closed.abort();
            await relay?.stop();
            await this.#release(
              warm,
              signal.aborted || (!started && startup.aborted),
            );
          }
        },
        lifetime.promise,
      );
      void service
        .then(
          () => ready.reject(new ToolFailure(this.#m.preview)),
          () => ready.reject(new ToolFailure(this.#m.preview)),
        )
        .finally(lifetime.resolve);
      await ready.promise;
    } finally {
      this.#starting.delete(port);
    }
  }
}

const backend = new PodmanSandbox();

const userBusHint = {
  en: 'The user D-Bus socket is missing, so Podman cannot reach systemd. Run `systemctl --user start dbus.socket`, then check again.',
  'zh-TW':
    '使用者 D-Bus socket 不存在，Podman 無法連上 systemd。請執行 `systemctl --user start dbus.socket` 後再檢查一次。',
};

/**
 * Installing Podman can bring in the user D-Bus socket after the user's
 * systemd manager started, and crun then fails with an authentication error.
 */
function userBusMissing() {
  const runtime = process.env.XDG_RUNTIME_DIR;
  return Boolean(runtime) && !existsSync(join(runtime!, 'bus'));
}

/** The end of a command's output for doctor; logs keep all of it. */
function lastLines(text: string, count = 10) {
  return text.trimEnd().split('\n').slice(-count).join('\n');
}

export default definePlugin({
  name: 'exec-podman',
  hostPrograms: [
    {
      program: 'podman',
      debian: 'podman',
      required: true,
      installUrl: 'https://podman.io/docs/installation',
      features: [
        { en: 'the Podman sandbox backend', 'zh-TW': 'Podman 沙箱後端' },
      ],
    },
    {
      program: 'newuidmap',
      debian: 'uidmap',
      packages: { dnf: 'shadow-utils', pacman: 'shadow' },
      required: true,
      installUrl: 'https://podman.io/docs/installation',
      features: [
        {
          en: 'rootless Podman user namespaces',
          'zh-TW': '無根權限 Podman 的使用者命名空間',
        },
      ],
    },
    {
      program: 'passt',
      debian: 'passt',
      required: true,
      installUrl: 'https://passt.top/',
      features: [
        {
          en: 'rootless Podman networking',
          'zh-TW': '無根權限 Podman 的網路',
        },
      ],
    },
  ],
  execBackends: [backend],
  async checks({ platform, runCommand, buildSandboxBase }) {
    const client = new PodmanClient();
    const check = async (
      id: string,
      title: string,
      zhTitle: string,
      success: string,
      failure: string,
      zhFailure: string,
      action: () => Promise<boolean>,
      hint?: { en: string; 'zh-TW': string },
    ): Promise<CheckItem> => {
      let ok = false;
      let error: unknown;
      try {
        ok = await action();
      } catch (caught) {
        error = caught;
      }
      if (ok)
        return {
          id,
          title,
          status: 'ok',
          detail: success,
          localized: {
            'zh-TW': {
              title: zhTitle,
              hint: zhFailure + (hint?.['zh-TW'] ?? ''),
            },
          },
        };
      const fix = hint && (userBusMissing() ? userBusHint : hint);
      const output =
        error instanceof ImageBuildFailure && lastLines(error.output);
      return {
        id,
        title,
        status: 'fail',
        detail: failure,
        ...(fix && { fix: { hint: fix.en } }),
        ...(error !== undefined && { error }),
        ...(output && { output }),
        localized: {
          'zh-TW': {
            title: zhTitle,
            hint: fix?.['zh-TW'] ?? zhFailure,
            detail: zhFailure,
          },
        },
        capabilities: ['exec'],
      };
    };
    const version = await check(
      'podman',
      'Podman',
      'Podman',
      'Podman is available.',
      'Podman is unavailable. Install Podman on Linux to enable this sandbox.',
      '找不到 Podman。請在 Linux 上安裝 Podman 以啟用沙箱。',
      async () =>
        platform === 'linux' &&
        (await runCommand(['podman', '--version'])).exitCode === 0,
    );
    if (version.status === 'fail') return [version];
    const rootless = await check(
      'podman-rootless',
      'Rootless Podman',
      '無根權限 Podman',
      'Podman can run without root.',
      'Podman could not initialize rootless storage and namespaces. Check the service user and Podman setup.',
      'Podman 無法初始化無根權限儲存與命名空間。請檢查服務使用者與 Podman 設定。',
      async () => {
        const result = await runCommand([
          'podman',
          ...client.args(['info', '--format={{.Host.Security.Rootless}}']),
        ]);
        return result.exitCode === 0 && result.stdout.trim() === 'true';
      },
    );
    if (rootless.status === 'fail') return [version, rootless];
    const image = await check(
      'podman-base-image',
      'Podman base image',
      'Podman 基礎映像檔',
      'The sandbox base image is ready.',
      'Podman could not build the Debian sandbox base image.',
      'Podman 無法建置 Debian 沙箱基礎映像檔。',
      async () => {
        if (!buildSandboxBase) return false;
        await buildSandboxBase(backend);
        return true;
      },
      {
        en: 'Check the base manifest, mirror access, and Podman storage.',
        'zh-TW': '請檢查基礎套件清單、鏡像站連線及 Podman 儲存空間。',
      },
    );
    return [version, rootless, image];
  },
});
