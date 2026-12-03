const expiry = 20 * 60_000;
const id = value => typeof value === "string" && /^[^\s\x00-\x1f\x7f]{1,512}$/u.test(value);
const target = value => typeof value === "string" && /^qqbot:(?:group|c2c):[a-zA-Z0-9_-]{1,128}$/u.test(value);
const receiptKey = (account, message) => JSON.stringify([account, message]);

export function createQqCompletion() {
  const messages = new Map();
  const runs = new Map();

  function remember(map, key, route) {
    for (const [old, previous] of map) {
      if (map.size < 1024 && Date.now() - previous.receivedAt < expiry) break;
      map.delete(old);
    }
    map.set(key, route);
  }

  function registerOrigins(api, receive) {
    api.on("message_received", (event, context) => {
      if (context.channelId !== "qqbot") return;
      const route = {
        accountId: context.accountId,
        sessionKey: context.sessionKey,
        senderId: event.senderId ?? context.senderId,
        replyToId: event.messageId ?? context.messageId,
        to: event.metadata?.originatingTo ?? event.from ?? context.conversationId,
        receivedAt: Date.now(),
      };
      if (!target(route.to) || ![route.accountId, route.sessionKey, route.senderId, route.replyToId].every(id) ||
          (event.sessionKey && event.sessionKey !== route.sessionKey) ||
          (context.senderId && context.senderId !== route.senderId)) return;
      const key = receiptKey(route.accountId, route.replyToId);
      const previous = messages.get(key);
      if (previous && ["sessionKey", "senderId", "to"].some(field => previous[field] !== route[field])) return;
      const run = context.runId ?? event.runId;
      if (context.runId && event.runId && context.runId !== event.runId) return;
      const previousRun = runs.get(run);
      if (previousRun && ["accountId", "replyToId", "sessionKey", "senderId", "to"]
        .some(field => previousRun[field] !== route[field])) return;
      remember(messages, key, route);
      if (id(run)) remember(runs, run, route);
      receive(event, route);
    });
  }

  function captureRoute({ sessionKey, runId, requester }) {
    const { accountId, senderId, sourceMessageId } = requester;
    const route = runs.get(runId) ?? (id(sourceMessageId) && messages.get(receiptKey(accountId, sourceMessageId)));
    if (!route || route.accountId !== accountId || route.senderId !== senderId || route.sessionKey !== sessionKey ||
        (sourceMessageId && route.replyToId !== sourceMessageId) || Date.now() - route.receivedAt >= expiry) return null;
    return { ...route, runId, sourceMessageId: route.replyToId };
  }

  async function deliver(api, route, text, claim) {
    if (!target(route.to) || ![route.accountId, route.replyToId, route.sessionKey].every(id)) return;
    const adapter = await api.runtime.channel.outbound.loadAdapter("qqbot");
    if (!adapter?.sendText || !await claim()) return;
    try {
      const result = await adapter.sendText({
        cfg: api.runtime.config.current(), to: route.to, accountId: route.accountId,
        replyToId: route.replyToId, sessionKey: route.sessionKey, text,
      });
      return { state: id(result?.messageId) ? "sent" : "uncertain" };
    } catch {
      return { state: "uncertain" };
    }
  }

  return { registerOrigins, captureRoute, deliver };
}
