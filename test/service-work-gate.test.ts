import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServiceWorkGate, DailyMaintenanceScheduler } from '../apps/server/src/ops/service-work-gate.js';
import { GracefulLifecycle } from '../apps/server/src/ops/graceful-lifecycle.js';
import type { CrewDb } from '../apps/server/src/store/db.js';

test('maintenance waits for idle and accepted work waits for maintenance', async () => {
  const gate = new ServiceWorkGate();
  let releaseWork!: () => void;
  const heldWork = new Promise<void>((resolve) => { releaseWork = resolve; });
  const working = gate.runWork(() => heldWork);
  assert.equal((await gate.runIfIdle(async () => 'maintenance')).ran, false);
  releaseWork();
  await working;
  let releaseMaintenance!: () => void;
  const heldMaintenance = new Promise<void>((resolve) => { releaseMaintenance = resolve; });
  const maintenance = gate.runIfIdle(() => heldMaintenance);
  let entered = false;
  const nextWork = gate.runWork(async () => { entered = true; });
  await Promise.resolve();
  assert.equal(entered, false);
  releaseMaintenance();
  assert.deepEqual(await maintenance, { ran: true, result: undefined });
  await nextWork;
  assert.equal(entered, true);
  assert.equal(gate.activeWork, 0);
});

test('scheduler runs once per day only in an idle lifecycle and stops after shutdown', async () => {
  const gate = new ServiceWorkGate();
  const lifecycle = new GracefulLifecycle({ stopAccepting() {}, releaseLeases() {}, flushStorage() {} });
  let day = 29;
  let count = 0;
  const scheduler = new DailyMaintenanceScheduler({} as CrewDb, '/unused', gate, lifecycle,
    async () => { count++; return { archivedEvents: 0, evictedMedia: 0 }; },
    () => new Date(Date.UTC(2026, 10, day)));
  assert.equal(await scheduler.tick(), true);
  assert.equal(await scheduler.tick(), false);
  day = 30;
  assert.equal(await scheduler.tick(), true);
  assert.equal(count, 2);
  day = 31;
  assert.deepEqual(await Promise.all([scheduler.tick(), scheduler.tick()]), [true, false]);
  assert.equal(count, 3);
  await lifecycle.shutdown();
  assert.equal(await scheduler.tick(), false);
});
