import type { SandboxImageSpec, SandboxPackages } from '@tsugimori/plugin-sdk';

import { workerFile } from '@tsugimori/plugin-sdk/sandbox-local';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PodmanClient } from './client.ts';

export const upstreamImage = 'docker.io/library/debian:trixie-slim';
export const imageRepository = 'localhost/tsugimori-sandbox';
export const nodePath = '/run/tsugimori-node';
export const workerPath = '/run/tsugimori-worker.ts';
export const socketPath = '/run/tsugimori-egress.sock';
export const proxyPort = '3128';
const proxy = 'http://127.0.0.1:' + proxyPort;
export const imagePattern = /^localhost\/tsugimori-sandbox:[a-f0-9]{64}$/u;

export const proxyVariables = [
  'HTTP_PROXY=' + proxy,
  'HTTPS_PROXY=' + proxy,
  'http_proxy=' + proxy,
  'https_proxy=' + proxy,
  'ALL_PROXY=' + proxy,
  'all_proxy=' + proxy,
  'NO_PROXY=',
  'no_proxy=',
];

/**
 * A failed image step. The message carries what Podman printed, the end of
 * standard output and then standard error, so logs keep the actual reason.
 */
export class ImageBuildFailure extends Error {
  readonly #output: string;

  constructor(message: string, output = '') {
    super(output ? message + '\n' + output : message);
    this.#output = output;
  }

  /** What Podman printed, without the summary line. */
  get output() {
    return this.#output;
  }
}

function hasPackages({ apt, pip }: SandboxPackages) {
  return apt.length > 0 || pip.length > 0;
}

function tag(parent: string, { apt, pip }: SandboxPackages) {
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        1,
        parent,
        [...new Set(apt)].sort(),
        [...new Set(pip)].sort(),
      ]),
    )
    .digest('hex');
  return imageRepository + ':' + hash;
}

function layers(upstream: string, spec: SandboxImageSpec) {
  const result = [
    { parent: upstream, image: tag(upstream, spec.base), manifest: spec.base },
  ];
  for (const manifest of [spec.chat, spec.temporary]) {
    if (!manifest || !hasPackages(manifest)) continue;
    const parent = result.at(-1)!.image;
    result.push({ parent, image: tag(parent, manifest), manifest });
  }
  return result;
}

function recipe(parent: string, { apt, pip }: SandboxPackages) {
  const aptPackages = [
    ...new Set([
      ...apt,
      ...(pip.length ? ['ca-certificates', 'python3-venv'] : []),
    ]),
  ];
  // argv is JSON-encoded. Package names are passed as positional parameters.
  const aptScript =
    'apt-get update; for name do apt-cache show -- "$name" | grep -Fx -- "Package: $name" >/dev/null || { printf "Package unavailable: %s\\n" "$name" >&2; exit 1; }; done; ' +
    'apt-get install -y --no-install-recommends -- "$@"; rm -rf /var/lib/apt/lists/*';
  const pipScript =
    'test -x /opt/venv/bin/pip || python3 -m venv /opt/venv; ' +
    'exec /opt/venv/bin/pip install --no-cache-dir --disable-pip-version-check --index-url https://pypi.org/simple/ -- "$@"';
  const step = (script: string, args: string[]) =>
    'RUN ' +
    JSON.stringify([
      nodePath,
      workerPath,
      'proxy',
      proxyPort,
      '/usr/bin/env',
      ...proxyVariables,
      'DEBIAN_FRONTEND=noninteractive',
      'PIP_CONFIG_FILE=/dev/null',
      '/bin/sh',
      '-ec',
      script,
      'install',
      ...args,
    ]);
  return [
    'FROM ' + parent,
    ...(aptPackages.length ? [step(aptScript, aptPackages)] : []),
    ...(pip.length ? [step(pipScript, pip)] : []),
    '',
  ].join('\n');
}

function check(result: Awaited<ReturnType<PodmanClient['run']>>) {
  if (result.exitCode !== 0)
    throw new ImageBuildFailure(
      `Podman exited with code ${result.exitCode}.`,
      [result.stdout.toString('utf8').trim(), result.stderr.trim()]
        .filter(Boolean)
        .join('\n'),
    );
}

export class PodmanImages {
  readonly #client: PodmanClient;
  #queue = Promise.resolve();

  constructor(client: PodmanClient) {
    this.#client = client;
  }

  #serial<T>(run: () => Promise<T>) {
    const job = this.#queue.then(run);
    this.#queue = job.then(
      () => {},
      () => {},
    );
    return job;
  }

  async #upstream(signal: AbortSignal, pull = false) {
    const inspect = () =>
      this.#client.run(
        ['image', 'inspect', '--format={{.Id}}', upstreamImage],
        { signal },
      );
    let result = await inspect();
    if (result.exitCode !== 0 && pull) {
      check(
        await this.#client.run(['pull', upstreamImage], { signal, tail: true }),
      );
      result = await inspect();
    }
    check(result);
    const id = result.stdout.toString('utf8').trim();
    if (!/^(?:sha256:)?[a-f0-9]{64}$/u.test(id))
      throw new ImageBuildFailure('Invalid upstream image ID');
    return id.replace(/^sha256:/u, '');
  }

  build(
    spec: SandboxImageSpec,
    options: { signal: AbortSignal; socketPath: string },
  ) {
    return this.#serial(async () => {
      const { signal } = options;
      const plan = layers(await this.#upstream(signal, true), spec);
      for (const { image, manifest, parent } of plan) {
        const exists = await this.#client.run(['image', 'exists', image], {
          signal,
        });
        if (exists.exitCode === 0) continue;
        const directory = await mkdtemp(
          join(tmpdir(), 'tsugimori-containerfile-'),
        );
        try {
          await writeFile(
            join(directory, 'Containerfile'),
            recipe(parent, manifest),
          );
          check(
            await this.#client.run(
              [
                'build',
                '--network=none',
                '--http-proxy=false',
                '--pull=never',
                '--force-rm',
                '--layers=false',
                '--tag',
                image,
                '--volume',
                process.execPath + ':' + nodePath + ':ro',
                '--volume',
                workerFile + ':' + workerPath + ':ro',
                '--volume',
                options.socketPath + ':' + socketPath + ':ro',
                directory,
              ],
              { signal, tail: true },
            ),
          );
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
      return plan.at(-1)!.image;
    });
  }

  prune(
    specs: readonly SandboxImageSpec[],
    leased: readonly string[],
    retire: (keep: ReadonlySet<string>) => Promise<void>,
  ) {
    return this.#serial(async () => {
      const signal = AbortSignal.timeout(20_000);
      const upstream = await this.#upstream(signal);
      const keep = new Set([
        ...leased,
        ...specs.flatMap((spec) =>
          layers(upstream, spec).map(({ image }) => image),
        ),
      ]);
      await retire(keep);
      const result = await this.#client.run(
        [
          'images',
          '--filter=reference=' + imageRepository + ':*',
          '--format={{.Repository}}:{{.Tag}}',
        ],
        { signal },
      );
      check(result);
      const orphaned = result.stdout
        .toString('utf8')
        .trim()
        .split('\n')
        .filter((image) => imagePattern.test(image) && !keep.has(image));
      // Podman retains images in use by containers.
      if (orphaned.length)
        await this.#client.run(['image', 'rm', '--', ...orphaned], { signal });
    });
  }
}
