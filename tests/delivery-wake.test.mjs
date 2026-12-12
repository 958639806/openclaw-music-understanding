import assert from "node:assert/strict";
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, resolve } from "node:path";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createMusicReview, name } from "../plugin/music-review.js";
import { createQqCompletion } from "../plugin/qq-completion.js";

// No real timers, file watches, worker processes or network traffic. Bind callbacks
// where the service creates them so that leaks of the QQ request context are visible.
async function fixture(t, runner = "host") {
  const context = new AsyncLocalStorage(), retained = [], timers = new Set(), watches = new Set();
  const originalStore = process.env.MUSIC_UNDERSTANDING_JOB_STORE;
  process.env.MUSIC_UNDERSTANDING_JOB_STORE = resolve("test-job-store");
  let now = 0, service, gate;
  t.after(async () => {
    gate?.resolve();
    try { await service?.stop(); } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (originalStore === undefined) delete process.env.MUSIC_UNDERSTANDING_JOB_STORE;
      else process.env.MUSIC_UNDERSTANDING_JOB_STORE = originalStore;
    }
  });
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (fn, delay) => {
    if (context.getStore()) retained.push("timer");
    const timer = { fire: AsyncResource.bind(fn), delay, unref() {} };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", timer => timers.delete(timer));
  t.mock.method(fs, "watch", (file, options, fn) => {
    if (context.getStore()) retained.push("watch");
    const watcher = {
      file, options, fire: AsyncResource.bind(fn),
      on(event, handler) { if (event === "error") this.fail = AsyncResource.bind(handler); },
      close() { watches.delete(this); },
    };
    watches.add(watcher);
    return watcher;
  });
  syncBuiltinESMExports();

  const controller = new AbortController(), lifecycle = { signal: controller.signal };
  if (runner !== "fallback") lifecycle.runInBackgroundContext = fn => {
    if (context.getStore() && runner === "throw") throw new Error("host stopping");
    if (context.getStore() && runner === "reject") return Promise.reject(new Error("host stopping"));
    return context.exit(fn);
  };
  const hooks = {}, queue = new Map(), deliveries = [], marks = [], claims = [], scans = [];
  let serial = 0, concurrent = 0, maxConcurrent = 0;
  const api = {
    lifecycle, on(key, handler) { hooks[key] = handler; }, registerService(value) { service = value; },
    runtime: { channel: { outbound: { async loadAdapter() {
      return { async sendText({ replyToId, to }) {
        deliveries.push([replyToId, to]);
        return { messageId: "ack-" + replyToId };
      } };
    } } } },
  };
  const review = createMusicReview(createQqCompletion(), async (_, operation, request) => {
    if (operation === "submit") {
      const job_id = request.key.slice(0, 32), duplicate = queue.has(job_id);
      if (!duplicate) queue.set(job_id, { job_id, route: request.route, state: "queued" });
      return { ok: true, state: "queued", job_id, duplicate };
    }
    if (operation === "notifications") {
      scans.push(request);
      maxConcurrent = Math.max(maxConcurrent, ++concurrent);
      const rows = [...queue.values()];
      const jobs = rows.filter(row => row.state === "finished");
      const active = rows.some(row => row.state === "queued");
      if (gate) await gate.promise;
      concurrent--;
      return { ok: true, active, jobs, next_after: null };
    }
    const job = queue.get(request.job_id);
    if (operation === "claim") {
      claims.push(request.job_id);
      if (job.state !== "finished") return { ok: true, claimed: false };
      job.state = "claimed";
      return { ok: true, claimed: true, job: { ...job, result: { recordings: [] } } };
    }
    assert.equal(operation, "mark");
    marks.push(request.delivery);
    job.state = request.delivery;
    return { ok: true };
  });

  function nextDelay() {
    assert.equal(timers.size, 1);
    return [...timers][0].delay;
  }
  async function poll(delay) {
    assert.equal(nextDelay(), delay);
    const [timer] = timers;
    timers.delete(timer);
    now += delay;
    timer.fire();
    await settle();
  }
  async function submit(group = false) {
    const senderId = "listener", accountId = "test", messageId = group ? "group-msg" : "direct-msg";
    const to = group ? "qqbot:group:room" : "qqbot:c2c:listener";
    const sessionKey = group ? "agent:main:qqbot:group:room" : "agent:main:qqbot:direct:listener";
    const ctx = { sessionKey, accountId, channelId: "qqbot", runId: "run-" + messageId, conversationId: to,
      requester: { channel: "qqbot", accountId, senderId, sourceMessageId: messageId, trigger: "user" } };
    const toolCallId = "call-" + (++serial), params = {};
    await context.run({ messageId }, async () => {
      hooks.message_received({ messageId, senderId, content: "点评 https://music.163.com/song?id=42",
        timestamp: Date.now(), metadata: { originatingChannel: "qqbot", originatingTo: to } }, ctx);
      assert.equal(hooks.before_tool_call({ toolName: name, toolCallId, params }, ctx), undefined);
      await review.execute(api, ctx, toolCallId, params);
    });
    await settle();
  }
  review.register(api);
  await service.start();
  await poll(2_500);
  assert.equal(nextDelay(), 15_000);
  return {
    service, controller, timers, watches, queue, retained, deliveries, claims, marks, scans, submit, poll, nextDelay,
    block() { gate = Promise.withResolvers(); },
    release() { gate.resolve(); gate = undefined; },
    finish() { for (const job of queue.values()) if (job.state === "queued") job.state = "finished"; },
    maxConcurrent: () => maxConcurrent,
  };
}

for (const runner of ["host", "fallback"]) {
  test(`${runner}: overlapping hints trigger one follow-up scan and one send per QQ request`, async t => {
    const f = await fixture(t, runner);
    await Promise.all([f.submit(), f.submit(true)]);
    await f.submit();
    assert.equal(f.queue.size, 2);
    assert.equal(f.watches.size, 1);
    const [watcher] = f.watches;
    assert.equal(basename(watcher.file), "worker.lock");
    assert.equal(watcher.options.persistent, false);
    f.block();
    await f.poll(2_500);
    f.finish();
    for (let i = 0; i < 30; i++) watcher.fire("change");
    assert.equal(f.timers.size, 0);
    assert.equal(f.claims.length, 0);
    f.release();
    await settle();
    await f.poll(40);
    assert.equal(f.maxConcurrent(), 1);
    assert.equal(f.scans.length, 3);
    assert.deepEqual(f.claims, [...f.queue.keys()]);
    assert.deepEqual(f.deliveries, [["direct-msg", "qqbot:c2c:listener"], ["group-msg", "qqbot:group:room"]]);
    assert.deepEqual(f.marks, ["sent", "sent"]);
    await f.poll(2_500);
    assert.equal(f.nextDelay(), 15_000);
    assert.equal(f.watches.size, 0);
    assert.deepEqual(f.retained, []);
  });
}

for (const action of ["stop", "abort"]) {
  test(`${action} during a scan drops pending hints and stale callbacks`, async t => {
    const f = await fixture(t);
    await f.submit();
    f.block();
    await f.poll(2_500);
    const [stale] = f.watches;
    stale.fire("change");
    const stopping = action === "abort" ? f.controller.abort() : f.service.stop();
    assert.equal(f.watches.size, 0);
    stale.fire("change");
    f.release();
    await stopping;
    await settle();
    assert.equal(f.timers.size, 0);
    assert.equal(f.deliveries.length, 0);
    if (action === "stop") {
      await f.service.start();
      stale.fire("change");
      f.finish();
      await f.poll(2_500);
      assert.equal(f.deliveries.length, 1);
    }
  });
}

for (const runner of ["throw", "reject"]) {
  test(`a background context failure (${runner}) leaves the existing poll armed`, async t => {
    const f = await fixture(t, runner);
    await f.submit();
    f.finish();
    assert.equal(f.watches.size, 0);
    await f.poll(15_000);
    assert.deepEqual(f.marks, ["sent"]);
  });
}

test("watcher errors fall back to regular polling without losing a result", async t => {
  const f = await fixture(t);
  await f.submit();
  const [watcher] = f.watches;
  watcher.fail(new Error("watch unavailable"));
  assert.equal(f.watches.size, 0);
  watcher.fire("change");
  f.finish();
  await f.poll(2_500);
  assert.deepEqual(f.marks, ["sent"]);
});

test("a submission during an empty scan prevents the return to idle polling", async t => {
  const f = await fixture(t);
  f.block();
  await f.poll(15_000);
  await f.submit();
  assert.equal(f.timers.size, 0);
  f.finish();
  f.release();
  await settle();
  await f.poll(2_500);
  assert.deepEqual(f.marks, ["sent"]);
  assert.equal(f.maxConcurrent(), 1);
});

test("an empty page with a cursor keeps polling and the final page resets that cursor", async () => {
  const cursor = "ab".repeat(16), requests = [], api = {};
  const review = createMusicReview(createQqCompletion(), async (_, operation, request) => {
    requests.push([operation, request]);
    return { ok: true, active: false, jobs: [], next_after: requests.length === 1 ? cursor : null };
  });
  assert.equal(await review.sweep(api), true);
  assert.equal(await review.sweep(api), false);
  assert.equal(await review.sweep(api), false);
  assert.deepEqual(requests, [
    ["notifications", {}], ["notifications", { after: cursor }], ["notifications", {}],
  ]);
});
