import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GracefulLifecycle } from '../apps/server/src/ops/graceful-lifecycle.js';

test('shutdown stops intake, drains tasks, releases leases and flushes storage', async () => {
  const calls: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const lifecycle = new GracefulLifecycle({
    stopAccepting: () => { calls.push('stop'); },
    releaseLeases: () => { calls.push('leases'); },
    flushStorage: () => { calls.push('flush'); },
  }, 100);
  const running = lifecycle.run(async () => { await hold; });
  const shutdown = lifecycle.shutdown();
  assert.equal(lifecycle.isAccepting, false);
  await assert.rejects(lifecycle.run(async () => {}), /SERVER_SHUTTING_DOWN/);
  release();
  await running;
  assert.deepEqual(await shutdown, { drained: true, pending: 0 });
  assert.deepEqual(calls, ['stop', 'leases', 'flush']);
});

test('shutdown timeout returns a recoverable pending count', async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const lifecycle = new GracefulLifecycle({ stopAccepting() {}, releaseLeases() {}, flushStorage() {} }, 1);
  const running = lifecycle.run(async () => { await hold; });
  assert.deepEqual(await lifecycle.shutdown(), { drained: false, pending: 1 });
  release();
  await running;
});

test('shutdown drains work spawned by an accepted task while stopping', async () => {
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const second = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const lifecycle = new GracefulLifecycle({ stopAccepting() {}, releaseLeases() {}, flushStorage() {} }, 100);
  const running = lifecycle.run(async () => {
    await first;
    lifecycle.track(second);
  });
  const shutdown = lifecycle.shutdown();
  releaseFirst();
  await running;
  assert.equal(lifecycle.activeCount, 1);
  releaseSecond();
  assert.deepEqual(await shutdown, { drained: true, pending: 0 });
});
