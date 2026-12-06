import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createQqCompletion } from "../plugin/qq-completion.js";

const sessionKey = "agent:main:qqbot:group:music-room";
const target = "qqbot:group:Music-Room";
const actor = { sessionKey, accountId: "test", senderId: "listener", channel: "qqbot" };
const request = { ...actor, runId: "model-run", requester: { channel: "qqbot", senderId: "listener", accountId: "test" } };

function fixture() {
  const qq = createQqCompletion(), hooks = {}, received = [];
  qq.registerOrigins({ on(name, handler) { hooks[name] = handler; } }, (event, route) => received.push(route));
  const observe = (messageId, extra = {}) => hooks.message_received({
    senderId: actor.senderId, messageId, timestamp: Date.now(), metadata: { originatingTo: target, originatingChannel: "qqbot" },
    ...extra,
  }, { ...actor, channelId: "qqbot", conversationId: target, messageId });
  function prompt(messageId, ctx = request) {
    const digest = createHash("sha256").update(JSON.stringify(["qqbot", "test", target, messageId])).digest("hex");
    hooks.before_prompt_build({ currentUserMessageId: `channel-user:v1:${digest}` }, ctx);
  }
  return { qq, observe, received, prompt };
}

test("an admission without sourceMessageId binds one exact QQ actor, conversation and run", () => {
  const { qq, observe, prompt } = fixture();
  observe("original"); prompt("original");
  assert.equal(qq.captureRoute(request).replyToId, "original");
  for (const change of [
    { accountId: "other", requester: { ...request.requester, accountId: "other" } },
    { senderId: "other", requester: { ...request.requester, senderId: "other" } },
    { sessionKey: sessionKey + "-other" }, { runId: "other-run" }, { trigger: "cron" },
    { requester: { ...request.requester, target: "qqbot:group:Another" } },
    { requester: { ...request.requester, sourceMessageId: "foreign" } },
  ]) assert.ok(!qq.captureRoute({ ...request, ...change }));
  observe("later"); prompt("later");
  assert.ok(!qq.captureRoute(request), "a run attributed to two different messages is ambiguous");
});

test("inbound with a conflicting group or sender cannot supply a music source", () => {
  const { qq, observe, received, prompt } = fixture();
  observe("media", { metadata: { originatingTo: "qqbot:group:Other-Room" } });
  observe("media", { senderId: "someone-else" });
  prompt("media");
  assert.equal(received.length, 0);
  assert.ok(!qq.captureRoute(request));
});

test("a lost acknowledgement uses one claimed send and retains an uncertain outcome", async () => {
  const { qq, observe, prompt } = fixture();
  observe("original"); prompt("original");
  const original = qq.captureRoute(request);
  let sends = 0, claims = 0;
  const api = { runtime: { channel: { outbound: { async loadAdapter() {
    return { async sendText(payload) {
      assert.equal(payload.replyToId, original.replyToId);
      assert.equal(payload.to, original.to);
      assert.equal(payload.accountId, original.accountId);
      assert.equal(payload.sessionKey, original.sessionKey);
      sends++;
      return {};
    } };
  } } } } };
  const outcome = await qq.deliver(api, original, "music review", async () => { claims++; return true; });
  assert.equal(outcome.state, "uncertain");
  assert.equal(claims, 1); assert.equal(sends, 1);
  await qq.deliver(api, original, "music review", async () => false);
  assert.equal(sends, 1);
});
