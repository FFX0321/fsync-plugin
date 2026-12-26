import assert from "node:assert/strict";
import test from "node:test";
import { PollController } from "../poll-controller";

test("starts only one timer and prevents overlapping polls", async () => {
  const ticks: Array<() => void> = [];
  let pollCount = 0;
  let releasePoll: (() => void) | undefined;
  const controller = new PollController(
    () => {
      pollCount++;
      return new Promise<void>((resolve) => {
        releasePoll = resolve;
      });
    },
    5000,
    (callback) => {
      ticks.push(callback);
      return ticks.length;
    },
    () => {},
  );

  controller.start();
  controller.start();
  assert.equal(ticks.length, 1);

  ticks[0]();
  ticks[0]();
  assert.equal(pollCount, 1);

  releasePoll?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  ticks[0]();
  assert.equal(pollCount, 2);
  releasePoll?.();
  controller.stop();
});

test("stops future ticks and can restart without reviving an old timer", () => {
  const ticks: Array<() => void> = [];
  const cleared: number[] = [];
  let pollCount = 0;
  const controller = new PollController(
    async () => {
      pollCount++;
    },
    5000,
    (callback) => {
      ticks.push(callback);
      return ticks.length;
    },
    (handle) => cleared.push(handle),
  );

  controller.start();
  controller.stop();
  ticks[0]();
  assert.deepEqual(cleared, [1]);
  assert.equal(pollCount, 0);

  controller.start();
  ticks[0]();
  ticks[1]();
  assert.equal(pollCount, 1);
  controller.stop();
});

test("reports rejected polls and permits the next interval", async () => {
  const ticks: Array<() => void> = [];
  const errors: unknown[] = [];
  let pollCount = 0;
  const controller = new PollController(
    async () => {
      pollCount++;
      if (pollCount === 1) throw new Error("offline");
    },
    5000,
    (callback) => {
      ticks.push(callback);
      return ticks.length;
    },
    () => {},
    (error) => errors.push(error),
  );

  controller.start();
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(pollCount, 2);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /offline/);
  controller.stop();
});

test("interval updates replace one active timer and never resume a stopped timer", () => {
  const intervals: number[] = [];
  const stopped: number[] = [];
  const poller = new PollController(async () => {}, 5000, (_, ms) => intervals.push(ms), id => stopped.push(id));
  poller.start();
  poller.setIntervalMs(2000);
  poller.setIntervalMs(2000);
  poller.stop();
  poller.setIntervalMs(60000);
  assert.deepEqual(intervals, [5000, 2000]);
  assert.deepEqual(stopped, [1, 2]);
});
