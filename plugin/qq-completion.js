import { createHash } from "node:crypto";

const id = value => typeof value === "string" && /^[^\s\x00-\x1f\x7f]{1,1024}$/u.test(value);
const lifetime = 20 * 60_000;
const key = (...parts) => JSON.stringify(parts);
const targetPattern = /^qqbot:(group|c2c):([A-Za-z0-9_-]{1,128})$/u;

function validRoute(route) {
  if (!route || ![route.sessionKey, route.accountId, route.senderId, route.replyToId].every(id) ||
      !Number.isSafeInteger(route.receivedAt) || route.receivedAt <= 0 || route.receivedAt > Date.now()) return false;
  const target = targetPattern.exec(route.to);
  if (!target) return false;
  const [, scope, peer] = target;
  const session = /^agent:[a-z0-9_-]+:qqbot:(?:([a-z0-9_-]+):)?(group|c2c|direct):([a-z0-9_-]+)$/iu.exec(route.sessionKey);
  if (scope === "c2c" && peer.toLowerCase() !== route.senderId.toLowerCase()) return false;
  if (!session) return scope === "c2c" && /^agent:[a-z0-9_-]+:main$/iu.test(route.sessionKey);
  return (!session[1] || session[1].toLowerCase() === route.accountId.toLowerCase()) &&
    (session[2] === "group" ? "group" : "c2c") === scope && session[3].toLowerCase() === peer.toLowerCase();
}

function sameActor(route, ctx) {
  return route && route.sessionKey === ctx.sessionKey &&
    (!ctx.senderId || route.senderId === ctx.senderId) && (!ctx.accountId || route.accountId === ctx.accountId) &&
    [ctx.channel, ctx.messageProvider].every(value => !value || value === "qqbot") &&
    (!ctx.trigger || ctx.trigger === "user");
}

function matchesTarget(value, route) {
  if (!value) return true;
  if (typeof value !== "string") return false;
  return value === route.to || value === route.to.slice(6) || value === route.to.split(":")[2];
}

export function createQqCompletion() {
  const messages = new Map(), turns = new Map(), runs = new Map();
  function remember(map, k, value) {
    map.delete(k);
    if (map.size >= 2048) map.delete(map.keys().next().value);
    map.set(k, value);
  }
  function rememberRun(sessionKey, runId, messageKey) {
    if (!id(runId)) return;
    const k = key(sessionKey, runId);
    remember(runs, k, runs.has(k) && runs.get(k) !== messageKey ? null : messageKey);
  }
  function origin(messageKey) {
    const route = messages.get(messageKey);
    return route && Date.now() - route.receivedAt < lifetime ? route : undefined;
  }

  function registerOrigins(api, receive) {
    api.on("message_received", (event, ctx) => {
      if (ctx.channelId !== "qqbot" || ctx.trigger && ctx.trigger !== "user") return;
      const meta = event.metadata ?? {};
      const rawTo = meta.originatingTo ?? ctx.conversationId;
      const route = {
        accountId: ctx.accountId, sessionKey: ctx.sessionKey,
        senderId: event.senderId ?? ctx.senderId, replyToId: event.messageId ?? ctx.messageId,
        to: rawTo, receivedAt: event.timestamp ?? Date.now(),
      };
      if (!validRoute(route) || Date.now() - route.receivedAt >= lifetime ||
          !sameActor(route, ctx) || !matchesTarget(ctx.conversationId, route) ||
          (meta.originatingChannel && meta.originatingChannel !== "qqbot") ||
          (meta.senderId && meta.senderId !== route.senderId) || (meta.messageId && meta.messageId !== route.replyToId) ||
          (event.accountId && event.accountId !== route.accountId) || (ctx.messageId && ctx.messageId !== route.replyToId) ||
          (event.sessionKey && event.sessionKey !== ctx.sessionKey) ||
          (event.runId && ctx.runId && event.runId !== ctx.runId)) return;
      const messageKey = key(route.accountId, route.replyToId);
      const prior = messages.get(messageKey);
      if (messages.has(messageKey) && (!prior || prior.sessionKey !== route.sessionKey ||
          prior.senderId !== route.senderId || prior.to !== route.to)) {
        remember(messages, messageKey, null);
        return;
      }
      remember(messages, messageKey, prior ?? route);
      // OpenClaw carries this scoped admission ID through queued turns and prompt rebuilds.
      const digest = createHash("sha256").update(key("qqbot", route.accountId.toLowerCase(), rawTo, route.replyToId)).digest("hex");
      remember(turns, "channel-user:v1:" + digest, messageKey);
      rememberRun(route.sessionKey, ctx.runId ?? event.runId, messageKey);
      receive(event, prior ?? route);
    });
    api.on("before_prompt_build", (event, ctx) => {
      if (!id(ctx.runId) || !id(event.currentUserMessageId) ||
          (ctx.inputProvenance?.kind && ctx.inputProvenance.kind !== "external_user")) return;
      const messageKey = turns.get(event.currentUserMessageId) ??
        (id(ctx.accountId) && key(ctx.accountId, event.currentUserMessageId));
      // An unobserved second admission in a coalesced run must invalidate an
      // older binding too. Never guess which message caused a tool invocation.
      rememberRun(ctx.sessionKey, ctx.runId, sameActor(origin(messageKey), ctx) ? messageKey : null);
    });
  }

  function captureRoute(ctx) {
    const r = ctx.requester;
    if (!r || r.channel !== "qqbot" || (r.trigger && r.trigger !== "user") ||
        ![r.accountId, r.senderId, ctx.runId, ctx.sessionKey].every(id)) return;
    const runKey = runs.get(key(ctx.sessionKey, ctx.runId));
    const source = r.sourceMessageId;
    if (runKey === null || source !== undefined && !id(source)) return;
    const explicit = source && (turns.get(source) ?? key(r.accountId, source));
    const messageKey = runKey ?? explicit ?? key(r.accountId, ctx.runId);
    const route = origin(messageKey);
    if (!sameActor(route, ctx) || route.accountId !== r.accountId || route.senderId !== r.senderId ||
        !matchesTarget(r.target, route)) return;
    if (explicit && explicit !== messageKey) return;
    return { ...route, runId: ctx.runId, sourceMessageId: source ?? route.replyToId };
  }

  async function deliver(api, route, text, claim) {
    if (!validRoute(route) || typeof text !== "string" || !text.trim()) return;
    const adapter = await api.runtime.channel.outbound.loadAdapter("qqbot");
    let send;
    const useReply = Date.now() - route.receivedAt < (route.to.startsWith("qqbot:group:") ? 5 : 60) * 60_000 - 5000;
    if (typeof adapter?.sendText === "function") {
      const cfg = api.runtime.config?.current?.() ?? api.config;
      send = async () => (await adapter.sendText({ cfg, to: route.to, accountId: route.accountId,
        sessionKey: route.sessionKey, replyToId: useReply ? route.replyToId : undefined, text }))?.messageId;
    }
    if (!send || !await claim()) return;
    try {
      return { state: id(await send()) ? "sent" : "uncertain" };
    } catch (error) {
      return { state: error?.sendState === "not-sent" ? "rejected" : "uncertain" };
    }
  }

  return { registerOrigins, captureRoute, deliver };
}
