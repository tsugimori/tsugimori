import type { RunnerJobEvent } from '@tsugimori/core/runner-protocol';

import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Job events wait in `outbox/<jobId>.jsonl` until the gateway acknowledges
 * them, so they survive disconnects and restarts. Each event is written
 * before it is sent. Once all of a job's events are acknowledged,
 * `outbox/<jobId>.seq` keeps its last sequence number, so a restarted runner
 * continues the numbering instead of reusing numbers the gateway already
 * stored.
 */
export class Outbox {
  readonly #dir: string;
  readonly #seq = new Map<string, number>();
  #queue = Promise.resolve();

  constructor(dir: string) {
    this.#dir = dir;
  }

  #file(jobId: string, extension = 'jsonl') {
    if (!/^[\w-]+$/.test(jobId)) throw new Error(`Invalid job ID ${jobId}`);
    return join(this.#dir, `${jobId}.${extension}`);
  }

  #serial<T>(work: () => Promise<T>) {
    const run = this.#queue.then(work);
    this.#queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** Raises a job's last sequence number to at least `seq`. */
  setSeq(jobId: string, seq: number) {
    this.#seq.set(jobId, Math.max(this.#seq.get(jobId) ?? 0, seq));
  }

  seq(jobId: string) {
    return this.#seq.get(jobId) ?? 0;
  }

  /** Stores an event with the job's next sequence number and returns it. */
  append(event: DistributiveOmit<RunnerJobEvent, 'seq'>) {
    return this.#serial(async () => {
      const seq = (this.#seq.get(event.jobId) ?? 0) + 1;
      this.#seq.set(event.jobId, seq);
      const stored = { ...event, seq } as unknown as RunnerJobEvent;
      await mkdir(this.#dir, { recursive: true, mode: 0o700 });
      await appendFile(this.#file(event.jobId), JSON.stringify(stored) + '\n', {
        mode: 0o600,
      });
      return stored;
    });
  }

  /** Drops events up to `seq` once the gateway acknowledged them. */
  ack(jobId: string, seq: number) {
    return this.#serial(async () => {
      const events = await this.#read(jobId);
      const left = events.filter((event) => event.seq > seq);
      const file = this.#file(jobId);
      if (!left.length) {
        // The last number is kept before the events that held it go.
        const last = this.#file(jobId, 'seq');
        await writeFile(`${last}.tmp`, `${Math.max(this.seq(jobId), seq)}\n`, {
          mode: 0o600,
        });
        await rename(`${last}.tmp`, last);
        await rm(file, { force: true });
        return;
      }
      const temporary = `${file}.tmp`;
      await writeFile(
        temporary,
        left.map((event) => JSON.stringify(event)).join('\n') + '\n',
        { mode: 0o600 },
      );
      await rename(temporary, file);
    });
  }

  /**
   * Restores each job's last sequence number after a restart, from
   * `<jobId>.seq` and the unacknowledged events.
   */
  async restore() {
    await this.#serial(async () => {
      let files: string[] = [];
      try {
        files = await readdir(this.#dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      for (const file of files)
        if (file.endsWith('.seq')) {
          const seq = Number(await readFile(join(this.#dir, file), 'utf8'));
          if (Number.isInteger(seq))
            this.setSeq(file.slice(0, -'.seq'.length), seq);
        }
    });
    await this.pending();
  }

  /** Drops what is kept for a job the runner removed. */
  forget(jobId: string) {
    return this.#serial(async () => {
      this.#seq.delete(jobId);
      await rm(this.#file(jobId), { force: true });
      await rm(this.#file(jobId, 'seq'), { force: true });
    });
  }

  async #read(jobId: string): Promise<RunnerJobEvent[]> {
    let text: string;
    try {
      text = await readFile(this.#file(jobId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RunnerJobEvent);
  }

  /** Every unacknowledged event, per job in order. */
  pending() {
    return this.#serial(async () => {
      let files: string[];
      try {
        files = await readdir(this.#dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const events: RunnerJobEvent[] = [];
      for (const file of files.sort())
        if (file.endsWith('.jsonl')) {
          const jobEvents = await this.#read(file.slice(0, -'.jsonl'.length));
          for (const event of jobEvents) this.setSeq(event.jobId, event.seq);
          events.push(...jobEvents);
        }
      return events;
    });
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
