type TimerHandle = number;
type SetTimer = (callback: () => void, interval: number) => TimerHandle;
type ClearTimer = (handle: TimerHandle) => void;

export class PollController {
  private timer: TimerHandle | undefined;
  private generation = 0;
  private inFlight = false;

  constructor(
    private readonly poll: () => Promise<void>,
    private interval: number,
    private readonly setTimer: SetTimer = (callback, delay) => window.setInterval(callback, delay),
    private readonly clearTimer: ClearTimer = (handle) => window.clearInterval(handle),
    private readonly onError: (error: unknown) => void = (error) =>
      console.error("FSync remote polling failed:", error),
  ) {}

  setIntervalMs(value: number): void {
    if (this.interval === value) return;
    const running = this.timer !== undefined;
    this.stop();
    this.interval = value;
    if (running) this.start();
  }

  start(): void {
    if (this.timer !== undefined) return;
    const generation = ++this.generation;
    this.timer = this.setTimer(() => {
      void this.tick(generation);
    }, this.interval);
  }

  stop(): void {
    if (this.timer === undefined) return;
    this.generation++;
    this.clearTimer(this.timer);
    this.timer = undefined;
  }

  private async tick(generation: number): Promise<void> {
    if (generation !== this.generation || this.timer === undefined || this.inFlight) return;
    this.inFlight = true;
    try {
      await this.poll();
    } catch (error) {
      this.onError(error);
    } finally {
      this.inFlight = false;
    }
  }
}
