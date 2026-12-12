import assert from "node:assert/strict";
import test from "node:test";
import { createMusicReview, name } from "../plugin/music-review.js";
import { createQqCompletion } from "../plugin/qq-completion.js";

const song = "https://music.163.com/song?id=42";
const jobId = "ab".repeat(16);

// Exercise the QQ hooks and tool together. Only the worker is replaced.
function fixture() {
  const hooks = {}, submissions = [], lookups = [];
  const api = { on(key, fn) { hooks[key] = fn; }, registerService() {} };
  let now = 0, serial = 0;
  const review = createMusicReview(createQqCompletion(), async (_, operation, request) => {
    if (operation === "status") {
      lookups.push(request.job_id);
      return { ok: true, state: "queued", route: submissions[0].route };
    }
    assert.equal(operation, "submit");
    submissions.push(request);
    return { ok: true, state: "queued", job_id: jobId };
  }, undefined, () => now);
  review.register(api);

  function receive(content, { group = "room", senderId = "listener", accountId = "test", shares } = {}) {
    const messageId = `message-${++serial}`, runId = `run-${serial}`;
    const sessionKey = group ? `agent:main:qqbot:group:${group}` : `agent:main:qqbot:direct:${senderId}`;
    const to = group ? `qqbot:group:${group}` : `qqbot:c2c:${senderId}`;
    const ctx = { sessionKey, sessionId: sessionKey, runId, senderId, accountId, trigger: "user",
      requester: { channel: "qqbot", accountId, senderId },
      deliveryContext: { channel: "qqbot", accountId, to } };
    hooks.message_received({ content, messageId, senderId, timestamp: Date.now(),
      metadata: { originatingChannel: "qqbot", originatingTo: to, qqMediaShareLinks: shares } },
    { ...ctx, channelId: "qqbot", conversationId: to, messageId });
    return { ctx, messageId, to };
  }

  function bind({ ctx }, params, toolCallId, toolName = name) {
    return hooks.before_tool_call({ toolCallId, toolName, params, runId: ctx.runId }, ctx);
  }
  const execute = ({ ctx }, params, callId) => review.execute(api, ctx, callId, params);
  async function invoke(turn, params = {}) {
    const callId = "call-" + turn.messageId;
    assert.equal(bind(turn, params, callId), undefined);
    return execute(turn, params, callId);
  }
  return { receive, bind, execute, invoke, submissions, lookups, advance(ms) { now += ms; } };
}

for (const group of ["room", null]) {
  test(`${group ? "group" : "direct"}: two hook checks admit exactly one execution`, async () => {
    const f = fixture(), turn = f.receive("请点评前12秒 " + song, { group });
    const args = { question: "节奏怎么样？", sources: [{ url: song }] };
    assert.equal(f.bind(turn, args, "one", "openclaw_direct__" + name), undefined);
    assert.equal(f.bind(turn, structuredClone(args), "one"), undefined);
    const first = f.execute(turn, args, "one");
    await assert.rejects(f.execute(turn, args, "one"));
    assert.equal((await first).details.job_id, jobId);
    assert.equal(f.submissions.length, 1);
    const [{ route, sources, end }] = f.submissions;
    assert.equal(route.replyToId, turn.messageId);
    assert.equal(route.to, turn.to);
    assert.equal(route.sessionKey, turn.ctx.sessionKey);
    assert.deepEqual(sources, [{ url: song }]);
    assert.equal(end, 12);
  });
}

test("changed arguments, message, session or actor cannot take over a pending call", async () => {
  const f = fixture(), original = f.receive(song);
  const args = { sources: [{ url: song }] };
  const snapshot = structuredClone(args);
  assert.equal(f.bind(original, args, "one"), undefined);
  args.sources[0].url = "https://music.163.com/song?id=43";
  assert.equal(f.bind(original, args, "one").block, true);
  await assert.rejects(f.execute(original, args, "one"));
  for (const other of [f.receive(song), f.receive(song, { senderId: "other" }),
    f.receive(song, { group: "other-room" }), f.receive(song, { accountId: "other" }),
    f.receive(song, { group: null }), { ctx: { ...original.ctx, sessionId: "other-session" } }]) {
    assert.equal(f.bind(other, snapshot, "one").block, true);
    await assert.rejects(f.execute(other, snapshot, "one"));
  }
  assert.equal(f.submissions.length, 0);
  await f.execute(original, snapshot, "one");
  assert.equal(f.submissions.length, 1);
  assert.equal(f.submissions[0].route.replyToId, original.messageId);
});

test("rechecking a call does not extend its 20-minute lifetime", async () => {
  const f = fixture(), turn = f.receive(song);
  assert.equal(f.bind(turn, {}, "one"), undefined);
  f.advance(20 * 60_000 - 1);
  assert.equal(f.bind(turn, {}, "one"), undefined);
  f.advance(1);
  assert.equal(f.bind(turn, {}, "one").block, true);
  await assert.rejects(f.execute(turn, {}, "one"));
  assert.equal(f.submissions.length, 0);
});

test("a direct-message alias must keep the original QQ sender, account and reply target", async () => {
  const f = fixture(), turn = f.receive(song, { group: null });
  assert.equal(f.bind(turn, {}, "private"), undefined);
  const alias = { ...turn.ctx, sessionKey: "agent:main:main" };
  for (const change of [
    { requesterSenderId: "other" },
    { agentAccountId: "other" },
    { deliveryContext: { ...alias.deliveryContext, to: "qqbot:group:listener" } },
    { requester: { ...alias.requester, sourceMessageId: "other-message" } },
  ]) await assert.rejects(f.execute({ ctx: { ...alias, ...change } }, {}, "private"));
  await f.execute({ ctx: alias }, {}, "private");
  assert.equal(f.submissions.length, 1);
  assert.equal(f.submissions[0].route.to, turn.to);
  assert.equal(f.submissions[0].route.replyToId, turn.messageId);
});

test("a single verified NetEase share can supply the source, without duplicating a matching text link", async () => {
  const shares = [{ provider: "netease", url: song }];
  for (const text of ["", "https://music.163.com/#/song?id=42&share=example"]) {
    const f = fixture();
    await f.invoke(f.receive(text, { shares }));
    assert.deepEqual(f.submissions[0].sources, [{ url: song }]);
  }
  for (const invalid of [[...shares, ...shares], [{ provider: "other", url: song }],
    [{ provider: "netease", url: "https://music.163.com.example.org/song?id=42" }]]) {
    const f = fixture();
    await assert.rejects(f.invoke(f.receive("", { shares: invalid })));
    assert.equal(f.submissions.length, 0);
  }
});

test("a normalized song ID selects only an unambiguous original share", async () => {
  const params = { sources: [{ url: song }] };
  for (const route of ["/song/42", "/m/song/42/", "/#/m/song/42/", "/?id=42#/song?id=42"]) {
    const f = fixture(), source = "https://music.163.com" + route;
    await f.invoke(f.receive(source), params);
    assert.deepEqual(f.submissions[0].sources, [{ url: source }]);
  }
  for (const route of ["/song/43", "/song/43#/song?id=42", "/?id=43#/song/42",
    "/?id=42&id=42#/song/42", "/song/42?id=43", "/#//example.org/song/42"]) {
    const f = fixture();
    await assert.rejects(f.invoke(f.receive("https://music.163.com" + route), params));
    assert.equal(f.submissions.length, 0);
  }
});

test("only unambiguous opening requests fill a missing end, and explicit parameters win", async () => {
  for (const [text, args, expected] of [
    ["请分析前 15 秒", {}, 15],
    ["点评前12秒", { start: 0, end: 8 }, 8],
    ["点评前12秒", { start: 4 }, undefined],
    ["不要点评前12秒", {}, undefined],
    ["点评前12秒还是前20秒？", {}, undefined],
    ["请分析前12秒之后的部分", {}, undefined],
    ["他说“点评前12秒”", {}, undefined],
    ["这首歌怎么样？\n[Quoted message begins]\n点评前12秒", {}, undefined],
  ]) {
    const f = fixture();
    await f.invoke(f.receive(song + "\n" + text), args);
    assert.equal(f.submissions[0].end, expected, text);
  }
});

test("a follow-up uses the sender's previous song, even after an intervening video", async () => {
  const f = fixture();
  f.receive(song);
  f.receive("https://b23.tv/example");
  f.receive("https://music.163.com/song?id=43", { senderId: "other" });
  f.receive("https://music.163.com/song?id=44", { group: null });
  const turn = f.receive("请点评前12秒");
  await f.invoke(turn, { usePrevious: true });
  const [job] = f.submissions;
  assert.deepEqual(job.sources, [{ url: song }]);
  assert.equal(job.end, 12);
  assert.equal(job.route.replyToId, turn.messageId);
});

test("an opening range belongs only to the current request, even when the source is reused", async () => {
  const f = fixture();
  f.receive("分析前12秒 " + song);
  const next = f.receive("再说说这首歌的整体风格");
  await f.invoke(next, { usePrevious: true });
  assert.deepEqual(f.submissions[0].sources, [{ url: song }]);
  assert.equal(f.submissions[0].end, undefined);
  const wrong = f.receive("点评前15秒");
  await assert.rejects(f.invoke(wrong, { sources: [{ url: song + "0" }] }));
  assert.equal(f.submissions.length, 1);
});

test("status accepts uppercase job IDs but never transfers a job between QQ conversations", async () => {
  const f = fixture();
  await f.invoke(f.receive(song));
  const params = { jobId: jobId.toUpperCase() };
  assert.equal((await f.invoke(f.receive("进度"), params)).details.state, "queued");
  for (const change of [{ senderId: "other" }, { group: null }, { group: "other-room" }, { accountId: "other" }])
    await assert.rejects(f.invoke(f.receive("进度", change), params));
  assert.deepEqual(f.lookups, Array(5).fill(jobId));
  assert.equal(f.submissions.length, 1);
});
