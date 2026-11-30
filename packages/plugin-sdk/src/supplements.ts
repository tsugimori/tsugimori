/** A context batch can be sent while a tool is holding up the next request. */
export class SupplementGate {
  readonly signal: AbortSignal;
  readonly #closed = new AbortController();
  readonly #onFinish?: () => void;
  readonly #tools = new Set<string>();
  #ready = Promise.withResolvers<void>();

  constructor(signal: AbortSignal, onFinish?: () => void) {
    this.signal = AbortSignal.any([signal, this.#closed.signal]);
    this.#onFinish = onFinish;
    this.signal.addEventListener('abort', () => this.#ready.resolve(), {
      once: true,
    });
  }

  get open() {
    return this.#tools.size > 0;
  }

  get toolStarted() {
    return this.#ready.promise;
  }

  startTool(id: string) {
    if (this.signal.aborted) return;
    this.#tools.add(id);
    this.#ready.resolve();
  }

  finishTool(id: string) {
    if (this.#tools.delete(id) && !this.open)
      this.#ready = Promise.withResolvers<void>();
  }

  pause() {
    if (!this.open) return;
    this.#tools.clear();
    this.#ready = Promise.withResolvers<void>();
  }

  finish() {
    if (this.signal.aborted) return;
    this.stop();
    this.#onFinish?.();
  }

  stop() {
    this.#closed.abort();
  }
}
