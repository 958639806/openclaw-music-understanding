import { createHash } from "node:crypto";

const id = value => typeof value === "string" && /^[^\s\x00-\x1f\x7f]{1,1024}$/u.test(value);
const hexId = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu;
const sameId = (a, b) => a === b || (id(a) && id(b) && hexId.test(a) && hexId.test(b) && a.toLowerCase() === b.toLowerCase());
const lifetime = 20 * 60_000;
const key = (...parts) => JSON.stringify(parts);
const targetPattern = /^qqbot:(group|c2c):([A-Za-z0-9_-]{1,128})$/u;
const targetAlias = /^(?:qqbot:)?(group|c2c|direct|dm|user):([A-Za-z0-9_-]{1,128})$/iu;
const privateRoute = /^agent:([a-z0-9_-]+):qqbot:(?:([a-z0-9_-]+):)?(?:direct|c2c):([a-z0-9_-]+)$/iu;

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

function privateSession(session) {
  return session === "agent:main:main" || privateRoute.test(session);
}

function sameSession(route, sessionKey) {
  if (route.sessionKey === sessionKey) return true;
  if (!route.to.startsWith("qqbot:c2c:")) return false;
  const [, agent] = route.sessionKey.split(":", 2);
  if (sessionKey === "agent:main:main") return agent === "main";
  const match = privateRoute.exec(sessionKey);
  return !!match && match[1] === agent &&
    (!match[2] || match[2].toLowerCase() === route.accountId.toLowerCase()) && sameId(match[3], route.senderId);
}

export function sameQqScope(a, b) {
  return !!a && !!b && a.accountId === b.accountId && sameId(a.senderId, b.senderId) &&
    sameSession(a, b.sessionKey) && matchesTarget(b.to, a);
}

function sameActor(route, ctx) {
  return route && sameSession(route, ctx.sessionKey) &&
    (!ctx.senderId || sameId(route.senderId, ctx.senderId)) && (!ctx.accountId || route.accountId === ctx.accountId) &&
    [ctx.channel, ctx.messageProvider].every(value => !value || value === "qqbot") &&
    (!ctx.trigger || ctx.trigger === "user");
}

function matchesTarget(value, route) {
  if (!value) return true;
  if (typeof value !== "string") return false;
  const [, kind, peer] = route.to.split(":");
  if (sameId(value, peer)) return true;
  const target = targetAlias.exec(value);
  return !!target && (target[1].toLowerCase() === "group" ? "group" : "c2c") === kind && sameId(target[2], peer);
}

export function createQqCompletion() {
  const messages = new Map(), turns = new Map(), runs = new Map();
  function remember(map, k, value) {
    map.delete(k);
    if (map.size >= 2048) map.delete(map.keys().next().value);
    map.set(k, value);
  }
  function rememberRun(sessionKey, runId, messageKey, route) {
    if (!id(runId)) return;
    const keys = [key(sessionKey, runId)];
    if (route?.to?.startsWith("qqbot:c2c:") && id(route.accountId) && id(route.senderId)) {
      keys.push(key("private", route.accountId, route.senderId.toLowerCase(), runId));
    }
    for (const runKey of keys) {
      remember(runs, runKey, runs.has(runKey) && runs.get(runKey) !== messageKey ? null : messageKey);
    }
  }
  function runFor(ctx) {
    const exactKey = key(ctx.sessionKey, ctx.runId);
    const exact = runs.has(exactKey) ? runs.get(exactKey) : undefined;
    const r = ctx.requester;
    const aliasKey = privateSession(ctx.sessionKey) && id(r?.accountId) && id(r?.senderId)
      ? key("private", r.accountId, r.senderId.toLowerCase(), ctx.runId) : undefined;
    const alias = aliasKey && runs.has(aliasKey) ? runs.get(aliasKey) : undefined;
    if (exact === null || alias === null) return null;
    if (exact !== undefined && alias !== undefined && exact !== alias) return null;
    return exact ?? alias;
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
          (meta.senderId && !sameId(meta.senderId, route.senderId)) || (meta.messageId && meta.messageId !== route.replyToId) ||
          (event.accountId && event.accountId !== route.accountId) || (ctx.messageId && ctx.messageId !== route.replyToId) ||
          (event.sessionKey && event.sessionKey !== ctx.sessionKey) ||
          (event.runId && ctx.runId && event.runId !== ctx.runId)) return;
      const messageKey = key(route.accountId, route.replyToId);
      const prior = messages.get(messageKey);
      if (messages.has(messageKey) && !sameQqScope(prior, route)) {
        remember(messages, messageKey, null);
        return;
      }
      remember(messages, messageKey, prior ?? route);
      // OpenClaw carries this scoped admission ID through queued turns and prompt rebuilds.
      const digest = createHash("sha256").update(key("qqbot", route.accountId.toLowerCase(), rawTo, route.replyToId)).digest("hex");
      remember(turns, "channel-user:v1:" + digest, messageKey);
      rememberRun(route.sessionKey, ctx.runId ?? event.runId, messageKey, route);
      receive(event, prior ?? route);
    });
    api.on("before_prompt_build", (event, ctx) => {
      if (!id(ctx.runId) || !id(event.currentUserMessageId) ||
          (ctx.inputProvenance?.kind && ctx.inputProvenance.kind !== "external_user")) return;
      const messageKey = turns.get(event.currentUserMessageId) ??
        (id(ctx.accountId) && key(ctx.accountId, event.currentUserMessageId));
      // An unobserved second admission in a coalesced run must invalidate an
      // older binding too. Never guess which message caused a tool invocation.
      const route = origin(messageKey);
      rememberRun(ctx.sessionKey, ctx.runId, sameActor(route, ctx) ? messageKey : null, route);
    });
  }

  function captureRoute(ctx) {
    const r = ctx.requester;
    if (!r || r.channel !== "qqbot" || (r.trigger && r.trigger !== "user") ||
        ![r.accountId, r.senderId, ctx.runId, ctx.sessionKey].every(id)) return;
    const runKey = runFor(ctx);
    const source = r.sourceMessageId;
    if (runKey === null || source !== undefined && !id(source)) return;
    const explicit = source && (turns.get(source) ?? key(r.accountId, source));
    const messageKey = runKey ?? explicit ?? key(r.accountId, ctx.runId);
    const route = origin(messageKey);
    if (!sameActor(route, ctx) || route.accountId !== r.accountId || !sameId(route.senderId, r.senderId) ||
        !matchesTarget(r.target, route)) return;
    if (explicit && explicit !== messageKey) return;
    return { ...route, runId: ctx.runId, sourceMessageId: source ?? route.replyToId };
  }

  function matchesInvocation(binding, context) {
    const { route, sessionId, sessionKey } = binding;
    const { deliveryContext, requester, requesterSenderId, agentAccountId } = context;
    const sender = requesterSenderId ?? requester?.senderId;
    const account = agentAccountId ?? requester?.accountId ?? deliveryContext?.accountId;
    if (!id(context.sessionKey) || sessionId && context.sessionId && context.sessionId !== sessionId ||
        [context.messageChannel, deliveryContext?.channel, requester?.channel].some(channel => channel && channel !== "qqbot") ||
        [requesterSenderId, requester?.senderId].some(value => value && !sameId(value, route.senderId)) ||
        [agentAccountId, requester?.accountId, deliveryContext?.accountId].some(value => value && value !== route.accountId) ||
        requester?.trigger && requester.trigger !== "user" ||
        !matchesTarget(deliveryContext?.to, route) || !matchesTarget(requester?.target, route)) return false;
    if (requester?.sourceMessageId && requester.sourceMessageId !== route.sourceMessageId) {
      const explicit = turns.get(requester.sourceMessageId) ?? key(route.accountId, requester.sourceMessageId);
      if (explicit !== key(route.accountId, route.replyToId)) return false;
    }
    if (context.sessionKey === sessionKey && (!context.runId || context.runId === route.runId)) return true;
    if (!route.to.startsWith("qqbot:c2c:") || !sameSession(route, context.sessionKey) ||
        !sameId(sender, route.senderId) || account !== route.accountId || !id(context.runId)) return false;
    const observed = runFor({
      sessionKey: context.sessionKey, runId: context.runId,
      requester: { accountId: account, senderId: sender },
    });
    return observed === key(route.accountId, route.replyToId) ||
      observed === undefined && context.runId === route.runId;
  }

  async function deliver(api, route, claimText) {
    if (!validRoute(route)) return;
    const adapter = await api.runtime.channel.outbound.loadAdapter("qqbot");
    let send;
    const useReply = Date.now() - route.receivedAt < (route.to.startsWith("qqbot:group:") ? 5 : 60) * 60_000 - 5000;
    if (typeof adapter?.sendText === "function") {
      const cfg = api.runtime.config?.current?.() ?? api.config;
      send = async text => (await adapter.sendText({ cfg, to: route.to, accountId: route.accountId,
        sessionKey: route.sessionKey, replyToId: useReply ? route.replyToId : undefined, text }))?.messageId;
    }
    if (!send) return;
    const text = await claimText();
    if (typeof text !== "string" || !text.trim()) return { state: "rejected" };
    try {
      return { state: id(await send(text)) ? "sent" : "uncertain" };
    } catch (error) {
      return { state: error?.sendState === "not-sent" ? "rejected" : "uncertain" };
    }
  }

  return { registerOrigins, captureRoute, matchesInvocation, deliver };
}
