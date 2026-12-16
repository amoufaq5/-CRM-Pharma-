/**
 * How many password derivations may run at once, and how many may wait.
 *
 * scrypt runs on libuv's thread pool, four threads by default and shared with DNS and file
 * reads. A burst of sign-ins — or somebody scripting them — would otherwise queue without limit
 * behind those four threads, and every other request that touches the pool would queue behind
 * it. CrossEngin met this (ADR-0427) and capped concurrent derivations below the pool size; this
 * is the same cap. Over the waiting limit the request is refused at once, as a 429 the client can
 * retry, rather than held open.
 */
export class DerivationBusyError extends Error {
  constructor() {
    super("too many sign-ins are being checked at once; try again in a moment");
    this.name = "DerivationBusyError";
  }
}

export class Admission {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly concurrency = 3,
    private readonly maxWaiting = 64,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.maxWaiting) throw new DerivationBusyError();
      // The slot is HANDED OVER by the finishing caller rather than released and re-taken, so a
      // newcomer cannot slip into it between the two and push the count past the cap.
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.running += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next !== undefined) next();
      else this.running -= 1;
    }
  }
}
