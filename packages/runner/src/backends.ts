import type {
  RunnerBackendKind,
  RunnerTool,
} from '@tsugimori/core/runner-protocol';

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { RunnerConfig, RunnerPaths } from './config.ts';

import { claudeCodeVersion, containerfile } from './image.ts';
import { errorDetail, logLine } from './redact.ts';

export interface CommandResult {
  code: number;
  stderr: string;
  stdout: string;
}

export class CommandError extends Error {
  readonly code: number;
  readonly stderr: string;
  readonly stdout: string;

  constructor(command: string, result: CommandResult) {
    super(
      `${command} exited with ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().slice(-4000)}` : ''}`,
    );
    this.name = 'CommandError';
    this.code = result.code;
    this.stderr = result.stderr;
    this.stdout = result.stdout;
  }
}

/** Runs a command and collects its output; never throws for a non-zero exit. */
export function run(
  command: string,
  args: readonly string[],
  {
    cwd,
    env,
    input,
    timeoutMs = 10 * 60_000,
    maxBytes = 8 * 1024 * 1024,
  }: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    maxBytes?: number;
    timeoutMs?: number;
  } = {},
): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const keep = (current: string, chunk: Buffer) =>
      (current + chunk.toString('utf8')).slice(-maxBytes);
    child.stdout.on('data', (chunk: Buffer) => (stdout = keep(stdout, chunk)));
    child.stderr.on('data', (chunk: Buffer) => (stderr = keep(stderr, chunk)));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      stderr += `\n[killed after ${Math.round(timeoutMs / 1000)} s]`;
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? (signal ? 128 : 1),
        stdout,
        stderr,
      });
    });
    // A command that exits without reading its input closes the pipe first;
    // its exit status still tells the result.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE') return;
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(error);
    });
    child.stdin.end(input ?? '');
  });
}

/** Like `run`, but throws a CommandError with the full stderr on failure. */
export async function runChecked(
  command: string,
  args: readonly string[],
  options?: Parameters<typeof run>[2],
) {
  const result = await run(command, args, options);
  if (result.code !== 0)
    throw new CommandError([command, ...args.slice(0, 3)].join(' '), result);
  return result;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
}

/** Where jobs run: a container (podman or docker) or the host itself. */
export interface Backend {
  /** Starts the long-lived container (or does nothing on the host). */
  ensure(): Promise<void>;
  /** Runs a shell script and waits for it. */
  exec(script: string, options?: ExecOptions): Promise<CommandResult>;
  /** Starts a shell script that outlives the runner process. */
  execDetached(script: string, options?: ExecOptions): Promise<void>;
  /**
   * The image of the Claude CLI version jobs should run
   * (`BackendSetup.claudeVersion`); container backends only.
   */
  readonly image?: RunnerImage;
  /**
   * Starts a shell script with open pipes, for a dialogue such as a login
   * that waits for a pasted code.
   */
  interactive(
    script: string,
    options?: Omit<ExecOptions, 'input' | 'timeoutMs'>,
  ): Promise<ChildProcessWithoutNullStreams>;
  /**
   * Starts a fresh container for one job (`isolated`), returning its backend.
   * `turnRunning` tells whether the job's turn runs in it, which keeps the
   * container when the image changes.
   */
  isolate(
    jobId: string,
    turnRunning: () => boolean,
  ): Promise<Backend & { remove(): Promise<void> }>;
  readonly kind: RunnerBackendKind;
  /**
   * Gives files the agent wrote back to the runner's user. Rootful Docker
   * writes them as host root; it runs `chown` inside the container, so host
   * ownership never blocks the runner's own git steps and cleanup.
   */
  restoreOwnership(paths: readonly string[]): Promise<void>;
  /** Stops the container after idle time; keeps its writable layer. */
  stop(): Promise<void>;
}

/**
 * A container backend's image for the Claude CLI version it follows. The
 * image is built in the background while jobs keep running on the old one;
 * `ensure` switches the container once no turn runs in it.
 */
export interface RunnerImage {
  /** Why jobs cannot run the wanted version: its image build failed. */
  error(): string | undefined;
  /**
   * Starts building the wanted image in the background unless it exists, is
   * being built, or failed since the last `retry`.
   */
  prepare(): Promise<void>;
  /** Lets `prepare` and `ensure` build a version whose build failed again. */
  retry(): void;
  /**
   * Whether the container runs an older image than the wanted one, which is
   * built: `ensure` switches it once no turn runs.
   */
  switchPending(): boolean;
}

export interface BackendSetup {
  /**
   * The exact Claude CLI version the image installs: the last one the
   * gateway sent; `claudeCodeVersion` until it sent one.
   */
  claudeVersion?(): string | undefined;
  /**
   * Mounted read-only at its own path so jobs reach the runner's helpers
   * (`job-mcp`, `connect-proxy`): an installation's `app/slots`, which holds
   * both revisions, so an update that switches slots keeps the container;
   * otherwise the directory of the runner's code. See `codeMount`.
   */
  codeMount: string;
  config: RunnerConfig;
  /** Called when a background image build ended, built or failed. */
  onImage?(): void;
  paths: RunnerPaths;
  /**
   * Whether a job's turn runs in the shared container. While one does, a
   * changed image does not recreate the container, which would end the
   * turn: the container is recreated once no turn runs. Without it the
   * container is recreated at once, as in `runner connect`.
   */
  turnRunning?(): boolean;
}

export const containerPaths = {
  claudeHome: '/run/tsugimori/claude-home',
  data: '/gateway/data',
  journal: '/gateway/journal',
} as const;

/** Directories under the gateway's `data` that jobs must not read. */
export const maskedDataDirs = [
  'platforms',
  'ingress',
  'backups',
  '.remove',
  'gh',
  'credentials',
];

/**
 * Creates the directories the runner mounts into its container, because
 * Podman fails `run` and `start` on a missing source instead of creating it.
 * `recursive` leaves an existing directory, its mode and its content alone.
 * Share paths and the journal are not created: the owner names the former
 * and pairing records the latter only when it exists.
 */
export async function createMountSources(
  config: RunnerConfig,
  paths: RunnerPaths,
) {
  // Jobs first, so a missing runner root is created private too.
  await mkdir(paths.jobs, { recursive: true, mode: 0o700 });
  await mkdir(paths.repos, { recursive: true });
  await mkdir(paths.trees, { recursive: true });
  for (const dir of [paths.ssh, paths.hosts])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  if (config.local) {
    const workspace = config.local.workspace;
    // An empty Claude home is what the Claude agent creates on its first run.
    for (const dir of [
      resolve(workspace, config.local.claudeHome),
      join(workspace, 'data'),
    ])
      await mkdir(dir, { recursive: true, mode: 0o700 });
  }
}

/**
 * Changes with the image text, so a new tool choice or Claude CLI version
 * builds a new image.
 */
export function imageTag(tools: readonly RunnerTool[], claudeVersion: string) {
  return `tsugimori-runner:${createHash('sha256')
    .update(containerfile(tools, claudeVersion))
    .digest('hex')
    .slice(0, 12)}`;
}

/** Characters of a failed build's error in `cliError`; the log has it all. */
const imageErrorChars = 1_000;

/**
 * The image builds of one runner, shared by its container and the containers
 * of its isolated jobs, so each image is built once and a failed build is not
 * repeated on every use.
 */
class ImageBuilds {
  readonly #kind: 'docker' | 'podman';
  readonly #builds = new Map<string, Promise<void>>();
  readonly #failed = new Map<string, string>();
  readonly #settled: () => void;
  /** The image the runner's newest container was started on. */
  current?: string;

  constructor(kind: 'docker' | 'podman', settled: () => void) {
    this.#kind = kind;
    this.#settled = settled;
  }

  async exists(tag: string) {
    return (await run(this.#kind, ['image', 'inspect', tag])).code === 0;
  }

  building(tag: string) {
    return this.#builds.has(tag);
  }

  failed(tag: string) {
    return this.#failed.get(tag);
  }

  retry() {
    this.#failed.clear();
  }

  /** Builds `tag` once, however many callers wait for it. */
  build(tag: string, text: string, version: string) {
    let build = this.#builds.get(tag);
    if (!build) {
      build = this.#build(tag, text)
        .then(
          () => {
            this.#failed.delete(tag);
          },
          (error: unknown) => {
            logLine((line) => line, 'error', 'runner.image_build_failed', {
              tag,
              claudeVersion: version,
              detail: errorDetail(error),
            });
            const message =
              error instanceof Error ? error.message : String(error);
            this.#failed.set(
              tag,
              `The runner image with Claude CLI ${version} failed to build: ${message.slice(0, imageErrorChars)}`,
            );
            throw error;
          },
        )
        .finally(() => {
          this.#builds.delete(tag);
        });
      this.#builds.set(tag, build);
    }
    return build;
  }

  /** Builds `tag` in the background unless it is built, building or failed. */
  async prepare(tag: string, text: string, version: string) {
    if (this.#failed.has(tag) || this.#builds.has(tag)) return;
    if (await this.exists(tag)) return;
    if (this.#builds.has(tag)) return;
    void this.build(tag, text, version).then(this.#settled, this.#settled);
  }

  async #build(tag: string, text: string) {
    const context = await mkdtemp(join(tmpdir(), 'tsugimori-runner-image-'));
    try {
      // A file, not `-f -`: the engine opens /dev/stdin, which fails on the socket Node gives a child's stdin.
      const file = join(context, 'Containerfile');
      await writeFile(file, text);
      const result = await run(
        this.#kind,
        ['build', '-t', tag, '-f', file, context],
        {
          timeoutMs: 60 * 60_000,
        },
      );
      if (result.code !== 0) {
        const tail = (result.stdout + result.stderr).slice(-8192);
        throw new CommandError(`${this.#kind} build`, {
          ...result,
          stderr: tail,
        });
      }
    } finally {
      await rm(context, { recursive: true, force: true });
    }
  }
}

class HostBackend implements Backend {
  readonly kind = 'host' as const;

  async ensure() {}

  exec(script: string, { cwd, env, input, timeoutMs }: ExecOptions = {}) {
    return run('sh', ['-c', script], {
      cwd,
      env: { ...process.env, ...env },
      input,
      timeoutMs,
    });
  }

  async execDetached(script: string, { cwd, env }: ExecOptions = {}) {
    const child = spawn('setsid', ['sh', '-c', script], {
      cwd,
      env: { ...process.env, ...env },
      detached: true,
      stdio: 'ignore',
    });
    await new Promise<void>((resolvePromise, reject) => {
      child.once('spawn', resolvePromise);
      child.once('error', reject);
    });
    child.unref();
  }

  async interactive(
    script: string,
    { cwd, env }: Omit<ExecOptions, 'input' | 'timeoutMs'> = {},
  ) {
    return spawn('sh', ['-c', script], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  async isolate() {
    return Object.assign(new HostBackend(), { remove: async () => {} });
  }

  async restoreOwnership() {}

  async stop() {}
}

class ContainerBackend implements Backend {
  readonly kind: 'docker' | 'podman';
  readonly #setup: BackendSetup;
  readonly #name: string;
  readonly #ephemeral: boolean;
  readonly #turnRunning: () => boolean;
  readonly #images: ImageBuilds;
  #ready?: Promise<void>;
  /** The spec the running container was kept on, logged once per spec. */
  #kept?: string;
  /** The image the container runs, as the last `ensure` left it. */
  #runs?: string;
  readonly image: RunnerImage;

  constructor(
    kind: 'docker' | 'podman',
    setup: BackendSetup,
    name = `tsugimori-runner-${setup.config.gateway.runnerId}`,
    ephemeral = false,
    turnRunning = () => setup.turnRunning?.() ?? false,
    images = new ImageBuilds(kind, () => setup.onImage?.()),
  ) {
    this.kind = kind;
    this.#setup = setup;
    this.#name = name;
    this.#ephemeral = ephemeral;
    this.#turnRunning = turnRunning;
    this.#images = images;
    this.image = {
      error: () => this.#images.failed(this.#wanted().tag),
      prepare: () => {
        const { tag, text, version } = this.#wanted();
        return this.#images.prepare(tag, text, version);
      },
      retry: () => this.#images.retry(),
      switchPending: () => {
        const { tag } = this.#wanted();
        return (
          this.#runs !== undefined &&
          this.#runs !== tag &&
          !this.#images.building(tag) &&
          !this.#images.failed(tag)
        );
      },
    };
  }

  /** The image of the Claude CLI version the runner follows. */
  #wanted() {
    const { tools } = this.#setup.config;
    const version = this.#setup.claudeVersion?.() ?? claudeCodeVersion;
    return {
      tag: imageTag(tools, version),
      text: containerfile(tools, version),
      version,
    };
  }

  /**
   * The image to start or keep the container on: the wanted one once it is
   * built. Until then, or when its build failed, the container keeps the
   * image it has (`current` for a new job container) while the build runs in
   * the background; only without any image does `ensure` wait for the build.
   */
  async #image(container: string | undefined) {
    const { tag, text, version } = this.#wanted();
    if (await this.#images.exists(tag)) return tag;
    const fallback = container ?? this.#images.current;
    if (fallback && fallback !== tag) {
      await this.#images.prepare(tag, text, version);
      return fallback;
    }
    await this.#images.build(tag, text, version);
    return tag;
  }

  #mounts() {
    const { config, paths, codeMount } = this.#setup;
    const id = config.gateway.runnerId;
    // Work, jobs and the runner code keep their host paths, because git
    // worktrees record absolute paths and the runner process reads them too.
    const args = [
      '-v',
      `tsugimori-runner-${id}-home:/root`,
      '-v',
      `${paths.work}:${paths.work}`,
      '-v',
      `${paths.jobs}:${paths.jobs}`,
      '-v',
      `${codeMount}:${codeMount}:ro`,
      // The work key, so the lead can fetch and push itself, and the known
      // hosts, writable so a host the lead reaches first is recorded.
      '-v',
      `${paths.ssh}:${paths.ssh}:ro`,
      '-v',
      `${paths.hosts}:${paths.hosts}`,
    ];
    if (process.env.NODE_EXTRA_CA_CERTS)
      args.push(
        '-v',
        `${process.env.NODE_EXTRA_CA_CERTS}:${process.env.NODE_EXTRA_CA_CERTS}:ro`,
      );
    for (const share of config.share)
      args.push('-v', `${share.path}:${share.target ?? share.path}:ro`);
    if (config.local) {
      const workspace = config.local.workspace;
      const data = join(workspace, 'data');
      args.push(
        '-v',
        `${resolve(workspace, config.local.claudeHome)}:${containerPaths.claudeHome}`,
        '-v',
        `${data}:${containerPaths.data}:ro`,
      );
      // Credential homes, ingress secrets, backups and the control socket stay
      // hidden. Podman copies a directory's content into a tmpfs mounted over
      // it unless told not to, which would expose what the tmpfs hides.
      const options =
        this.kind === 'podman' ? 'ro,size=4k,notmpcopyup' : 'ro,size=4k';
      for (const dir of maskedDataDirs)
        args.push('--tmpfs', `${containerPaths.data}/${dir}:${options}`);
      if (config.local.journal)
        args.push('-v', `${config.local.journal}:${containerPaths.journal}:ro`);
    }
    return args;
  }

  async #engine(args: string[], options?: Parameters<typeof run>[2]) {
    return runChecked(this.kind, args, options);
  }

  ensure() {
    this.#ready ??= this.#ensure().finally(() => {
      this.#ready = undefined;
    });
    return this.#ready;
  }

  async #ensure() {
    const inspect = await run(this.kind, [
      'inspect',
      '--format',
      '{{index .Config.Labels "tsugimori.image"}} {{.State.Running}}',
      this.#name,
    ]);
    const [image, running] =
      inspect.code === 0 ? inspect.stdout.trim().split(' ') : [];
    const tag = await this.#image(image?.split('@')[0] || undefined);
    const mounts = this.#mounts();
    // A container is recreated when its image or its mounts change.
    const spec = `${tag}@${createHash('sha256')
      .update(JSON.stringify(mounts))
      .digest('hex')
      .slice(0, 12)}`;
    if (inspect.code === 0) {
      if (image === spec) {
        this.#runs = tag;
        this.#images.current = tag;
        if (running === 'true') return;
        await createMountSources(this.#setup.config, this.#setup.paths);
        await this.#engine(['start', this.#name]);
        return;
      }
      // A new image would end the turns running in the container: it is kept
      // until none runs, and new jobs use the old image meanwhile. New mounts
      // recreate it at once, since jobs may need what only they hold; they
      // change only with the runner's configuration, not with an update.
      const sameMounts = image?.split('@')[1] === spec.split('@')[1];
      if (running === 'true' && sameMounts && this.#turnRunning()) {
        if (this.#kept !== spec)
          logLine((text) => text, 'info', 'runner.container_kept', {
            container: this.#name,
            current: image,
            next: spec,
          });
        this.#kept = spec;
        this.#runs = image?.split('@')[0];
        return;
      }
      // Recreate. The home volume survives.
      await this.#engine(['rm', '-f', this.#name]);
    }
    await createMountSources(this.#setup.config, this.#setup.paths);
    const proxy = Object.entries(process.env).filter(
      ([name, value]) =>
        value !== undefined &&
        /^(https?_proxy|no_proxy|node_extra_ca_certs)$/i.test(name),
    );
    await this.#engine([
      'run',
      '-d',
      ...(this.#ephemeral ? ['--rm'] : []),
      '--name',
      this.#name,
      '--label',
      `tsugimori.image=${spec}`,
      '--hostname',
      this.#name,
      ...mounts,
      ...proxy.flatMap(([name, value]) => ['-e', `${name}=${value}`]),
      '-e',
      'DISABLE_AUTOUPDATER=1',
      '-e',
      // Claude Code refuses to skip permissions as root outside a sandbox.
      'IS_SANDBOX=1',
      tag,
      'sleep',
      'infinity',
    ]);
    this.#runs = tag;
    this.#images.current = tag;
  }

  #execArgs(script: string, detached: boolean, { cwd, env }: ExecOptions) {
    return [
      'exec',
      ...(detached ? ['-d'] : ['-i']),
      ...(cwd ? ['-w', cwd] : []),
      ...Object.entries(env ?? {}).flatMap(([name, value]) => [
        '-e',
        `${name}=${value}`,
      ]),
      this.#name,
      'sh',
      '-c',
      script,
    ];
  }

  async exec(script: string, options: ExecOptions = {}) {
    await this.ensure();
    return run(this.kind, this.#execArgs(script, false, options), {
      input: options.input,
      timeoutMs: options.timeoutMs,
    });
  }

  async execDetached(script: string, options: ExecOptions = {}) {
    await this.ensure();
    await runChecked(
      this.kind,
      this.#execArgs(`exec setsid sh -c ${shellQuote(script)}`, true, options),
    );
  }

  async interactive(
    script: string,
    options: Omit<ExecOptions, 'input' | 'timeoutMs'> = {},
  ) {
    await this.ensure();
    return spawn(this.kind, this.#execArgs(script, false, options), {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  async restoreOwnership(paths: readonly string[]) {
    // Rootless Podman maps container root to the runner's user already.
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (
      this.kind !== 'docker' ||
      uid === undefined ||
      gid === undefined ||
      !paths.length
    )
      return;
    const result = await this.exec(
      `chown -R ${uid}:${gid} ${paths.map(shellQuote).join(' ')}`,
    );
    if (result.code !== 0) throw new CommandError('docker exec chown', result);
  }

  async isolate(jobId: string, turnRunning: () => boolean) {
    const backend = new ContainerBackend(
      this.kind,
      this.#setup,
      `${this.#name}-${jobId.slice(0, 8)}`,
      true,
      turnRunning,
      this.#images,
    );
    await backend.ensure();
    return Object.assign(backend, {
      remove: async () => {
        await run(this.kind, ['rm', '-f', backend.#name]);
      },
    });
  }

  async stop() {
    await run(this.kind, ['stop', '-t', '5', this.#name]);
    // A stopped container switches images when it is next used.
    this.#runs = undefined;
  }
}

export function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface ProbeFailure {
  backend: RunnerBackendKind;
  error: string;
  fix: string;
}

/** Checks one backend; throws with the command's full output when unusable. */
export async function probeBackend(kind: RunnerBackendKind) {
  if (kind === 'host') {
    await runChecked('git', ['--version']);
    await runChecked('claude', ['--version']);
    return;
  }
  const info = await runChecked(kind, ['info', '--format', 'json']);
  if (kind === 'podman') {
    let rootless: unknown;
    try {
      rootless = (
        JSON.parse(info.stdout) as {
          host?: { security?: { rootless?: unknown } };
        }
      ).host?.security?.rootless;
    } catch (error) {
      throw new Error('podman info did not return JSON', { cause: error });
    }
    if (rootless !== true)
      throw new Error(
        'podman is not running rootless for this user; jobs must not run as host root',
      );
  }
}

/**
 * Picks the first backend in `isolation` that passes its probe. `host` is
 * used only when listed; there is never a silent fallback.
 */
export async function chooseBackend(
  isolation: readonly RunnerBackendKind[],
  fix: Record<RunnerBackendKind, string>,
  probe: (kind: RunnerBackendKind) => Promise<void> = probeBackend,
) {
  const failures: ProbeFailure[] = [];
  for (const kind of isolation) {
    try {
      await probe(kind);
      return { kind, failures };
    } catch (error) {
      const detail =
        error instanceof CommandError
          ? `${error.message}${error.stdout.trim() ? `\n${error.stdout.trim().slice(-2000)}` : ''}`
          : error instanceof Error
            ? `${error.message}${(error as NodeJS.ErrnoException).code === 'ENOENT' ? ' (not installed)' : ''}`
            : String(error);
      failures.push({ backend: kind, error: detail, fix: fix[kind] });
    }
  }
  return { kind: undefined, failures };
}

export function createBackend(
  kind: RunnerBackendKind,
  setup: BackendSetup,
): Backend {
  return kind === 'host'
    ? new HostBackend()
    : new ContainerBackend(kind, setup);
}
