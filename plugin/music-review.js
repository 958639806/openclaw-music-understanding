import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { renderJob } from "./render.js";

export const name = "music_review";
export const description = "用户用文字或语音明确要求评价、听一听或比较歌曲时，提交后台音乐点评。结果会回到原 QQ 会话。";
const scopeFields = ["sessionKey", "accountId", "senderId", "to"];
const sameScope = (a, b) => scopeFields.every(field => a[field] === b[field]);
const receiptKey = route => JSON.stringify([...scopeFields.map(field => route[field]), route.replyToId]);
const fileLimit = 150 * 1024 * 1024;
const lifetime = 20 * 60_000;
const id = value => typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\s\x00-\x1f]/u.test(value);
const audioExtension = /\.(?:mp3|aac|flac|wav|m4a|ogg|oga|opus|amr|silk|slk|slac|aiff|wma|wv|mp4|mkv|webm|mov)$/iu;
const linkPattern = /https?:\/\/[^\s<>"'`\u2e80-\u9fff【】《》“”‘’（）。，、！？；：]+/giu;
const string = maxLength => ({ type: "string", minLength: 1, maxLength });

export const parameters = {
  type: "object", additionalProperties: false,
  properties: {
    jobId: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,80}$", description: "只查询已提交的本会话任务号。" },
    question: string(400),
    usePrevious: { type: "boolean", description: "明确引用同一发送者此前的歌曲时使用。忽略当前口述点评请求的录音附件。" },
    start: { type: "number", minimum: 0, maximum: 86400 },
    end: { type: "number", minimum: 2, maximum: 86400 },
    sources: {
      type: "array", minItems: 1, maxItems: 3,
      items: {
        type: "object", additionalProperties: false,
        properties: {
          attachment: { type: "integer", minimum: 1, maximum: 3, description: "当前或同一发送者刚才分享的音频附件序号。" },
          url: string(2048), title: string(160), artist: string(160),
        },
      },
    },
  },
};

function clean(value, limit) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\x00-\x1f\x7f]/u.test(value))
    throw new Error("请提供简短、有效的歌曲名称或问题。");
  return value.trim();
}

function normalizedLink(value) {
  try {
    const u = new URL(value.replace(/[)\],.!?;]+$/u, ""));
    if (!/^https?:$/u.test(u.protocol) || u.username || u.password || u.port) return;
    return u.href;
  } catch { /* An incomplete URL cannot select a recording. */ }
}

function mediaFrom(event, route) {
  if (event.mediaStagingPending === true || event.metadata?.mediaStagingPending === true || !Array.isArray(event.media)) return [];
  return [...new Set(event.media.filter(item => item?.path &&
    (!item.messageId || item.messageId === route.replyToId) &&
    (audioExtension.test(item.path) || String(item.contentType || item.mimeType || "").startsWith("audio/")))
    .map(item => item.path))].slice(0, 3);
}

function inDirectory(file, directory) {
  const tail = relative(directory, file);
  return tail && tail !== ".." && !tail.startsWith(".." + sep) && !isAbsolute(tail);
}

async function stagedAudio(path, api) {
  const state = api.runtime.state?.resolveStateDir?.() ?? join(homedir(), ".openclaw");
  try {
    const [file, media, info] = await Promise.all([realpath(path), realpath(join(state, "media")), stat(path)]);
    const roots = [join(media, "inbound"), join(media, "qqbot", "downloads")];
    if (roots.some(root => inDirectory(file, root)) &&
        info.isFile() && info.size > 0 && info.size <= fileLimit) return file;
  } catch { /* The cache may have expired before submission. */ }
  throw new Error("这份音频已无法读取，请重新发为文件附件。");
}

function workerCommand(api, operation, value) {
  const skill = api.pluginConfig?.skillDir || join(homedir(), ".openclaw", "workspace", "skills", "music-understanding");
  const python = join(skill, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return new Promise((resolve, reject) => {
    const p = spawn(python, [join(skill, "scripts", "music_jobs.py"), operation], {
      cwd: skill, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 8000,
    });
    let out = "";
    p.stdin.on("error", () => {});
    p.stdout.setEncoding("utf8").on("data", chunk => {
      out += chunk;
      if (out.length > 8 * 1024 * 1024) p.kill();
    });
    p.once("error", () => reject(new Error("音乐任务后端暂不可用。")));
    p.once("close", () => {
      try { resolve(JSON.parse(out)); }
      catch { reject(new Error("音乐任务回执暂不可用。")); }
    });
    p.stdin.end(JSON.stringify(value));
  });
}

export function createMusicReview(qq, command = workerCommand, readAudio = stagedAudio, now = Date.now,
  { inbox = new Map(), bindings = new Map() } = {}) {

  function remember(map, key, value) {
    const time = now();
    for (const [old, previous] of map) {
      if (time - previous.at < lifetime && map.size < 1024) break;
      map.delete(old);
    }
    map.set(key, { ...value, at: time });
  }

  function receive(event, route) {
    const files = mediaFrom(event, route);
    // A textless QQ attachment can carry a rendered envelope of earlier messages.
    const content = String(event.content ?? "");
    const wrapped = /^(?:\[qqbot(?: [^\]\r\n]*)?\] |\[(?:Quoted message|Merged messages) begins\]\r?\n)/iu.test(content);
    const links = wrapped ? [] : [...new Set((content.match(linkPattern) || []).map(normalizedLink).filter(Boolean))];
    if (files.length || links.length) {
      const prior = inbox.get(receiptKey(route));
      remember(inbox, receiptKey(route), { route, files: files.length ? files : prior?.files ?? [],
        links: links.length ? links : prior?.links ?? [] });
    }
  }

  function collectSources(route, explicit, previous) {
    const current = inbox.get(receiptKey(route));
    const recent = [...inbox.values()].reverse().filter(item => sameScope(item.route, route) && now() - item.at < lifetime);
    const prior = recent.filter(item => item !== current && item.route.receivedAt <= route.receivedAt);
    const selected = !previous && current && now() - current.at < lifetime ? [current, ...prior] : prior;
    if (explicit) return {
      files: [...new Set(selected.flatMap(item => item.files))].slice(0, 3),
      links: [...new Set(selected.flatMap(item => item.links))].slice(0, 12),
    };
    return selected[0] || { files: [], links: [] };
  }

  function bind(event, ctx) {
    if (String(event.toolName).replace(/^(?:mcp__openclaw__|openclaw__|openclaw_direct__|openclaw)/u, "") !== name) return;
    const r = ctx.requester;
    const runId = ctx.runId || event.runId;
    const callId = event.toolCallId || ctx.toolCallId;
    if (!r || r.channel !== "qqbot" || r.trigger && r.trigger !== "user" || !id(runId) || !id(callId) || !id(ctx.sessionKey) ||
        ctx.runId && event.runId && ctx.runId !== event.runId ||
        ctx.toolCallId && event.toolCallId && ctx.toolCallId !== event.toolCallId ||
        event.sessionKey && event.sessionKey !== ctx.sessionKey)
      return { block: true, blockReason: "当前请求没有可核实的 QQ 回复路线。" };
    const route = qq.captureRoute({ ...ctx, runId });
    if (!route) return { block: true, blockReason: "当前请求没有可核实的 QQ 回复路线。" };
    const key = JSON.stringify([ctx.sessionKey, callId]);
    if (bindings.has(key)) return { block: true, blockReason: "这次工具调用已经绑定。" };
    remember(bindings, key, { route });
  }

  async function select(inputs, available, api) {
    if (inputs === undefined) {
      if (available.files.length === 1) inputs = [{ attachment: 1 }];
      else if (!available.files.length && available.links.length === 1) inputs = [{ url: available.links[0] }];
    }
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 3)
      throw new Error("请指出要点评的附件、歌曲链接或歌名。");
    return Promise.all(inputs.map(async value => {
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          Object.keys(value).some(k => !["attachment", "url", "title", "artist"].includes(k)) ||
          [value.attachment, value.url, value.title].filter(v => v !== undefined).length !== 1 ||
          value.artist !== undefined && value.title === undefined)
        throw new Error("每份录音请选择一种来源。");
      if (value.attachment !== undefined) {
        const path = Number.isInteger(value.attachment) && value.attachment >= 1 && available.files[value.attachment - 1];
        if (!path) throw new Error("请从当前对话关联的音频附件中选择。");
        return { file: await readAudio(path, api) };
      }
      if (value.url !== undefined) {
        const url = normalizedLink(clean(value.url, 2048));
        if (!url || !available.links.includes(url)) throw new Error("请在当前 QQ 会话发送这首歌的公开链接。");
        return { url };
      }
      return { title: clean(value.title, 160), ...(value.artist === undefined ? {} : { artist: clean(value.artist, 160) }) };
    }));
  }

  async function execute(api, context, callId, params = {}, signal) {
    const key = JSON.stringify([context.sessionKey, callId]);
    const bound = bindings.get(key);
    bindings.delete(key);
    if (!bound || now() - bound.at >= lifetime ||
        context.runId && context.runId !== bound.route.runId ||
        context.deliveryContext?.channel && context.deliveryContext.channel !== "qqbot" ||
        context.deliveryContext?.accountId && context.deliveryContext.accountId !== bound.route.accountId ||
        context.requesterSenderId && context.requesterSenderId !== bound.route.senderId ||
        context.agentAccountId && context.agentAccountId !== bound.route.accountId)
      throw new Error("请在原 QQ 会话提交音乐点评。");
    const { route } = bound;
    signal?.throwIfAborted();
    context.assertInvocationCurrent?.();
    if (params.jobId !== undefined) {
      if (Object.keys(params).length !== 1 || typeof params.jobId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/u.test(params.jobId))
        throw new Error("请只填写当前会话的音乐点评任务号。");
      const job = await command(api, "status", { job_id: params.jobId });
      if (!job.ok || !job.route || !sameScope(job.route, route)) throw new Error("当前会话没有这个点评任务。");
      const text = ["queued", "running"].includes(job.state) ? "音乐点评正在后台处理。" : renderJob(job);
      return { content: [{ type: "text", text }], details: { state: job.state, delivery: job.delivery } };
    }
    const { sources, start, end, question, usePrevious } = params;
    if (Object.keys(params).some(k => !["sources", "start", "end", "question", "usePrevious"].includes(k)) ||
        usePrevious !== undefined && typeof usePrevious !== "boolean" ||
        [start, end].some(v => v !== undefined && (!Number.isFinite(v) || v < 0 || v > 86400)) ||
        end !== undefined && end - (start ?? 0) < 2 - 0.0000001) throw new Error("请提供至少 2 秒的有效选段。");
    const chosen = await select(sources, collectSources(route, sources !== undefined, usePrevious), api);
    signal?.throwIfAborted();
    context.assertInvocationCurrent?.();
    const dedupe = createHash("sha256").update(receiptKey(route)).digest("hex");
    const result = await command(api, "submit", { key: dedupe, sources: chosen, start, end,
      question: question === undefined ? undefined : clean(question, 400), route });
    if (!result.ok || !id(result.job_id)) throw new Error(result.error || "后台音乐任务提交失败。");
    const text = result.duplicate ? `音乐点评已登记，任务号 ${result.job_id}。` :
      `已提交后台音乐点评，任务号 ${result.job_id}，结束后会发回当前 QQ 会话。`;
    return { content: [{ type: "text", text }], details: { job_id: result.job_id, state: result.state } };
  }

  async function sweep(api) {
    const list = await command(api, "notifications", {});
    if (!list.ok) return;
    for (const { job_id, route } of list.jobs || []) {
      if (!id(job_id) || !route) continue;
      const job = await command(api, "status", { job_id });
      if (!job.ok || !job.route || receiptKey(job.route) !== receiptKey(route) || job.route.to !== route.to) continue;
      const text = renderJob(job);
      let claimed = false;
      let result;
      try {
        result = await qq.deliver(api, route, text, async () => {
          const claim = await command(api, "claim", { job_id });
          claimed = claim.ok && claim.claimed === true;
          return claimed;
        });
      } finally {
        if (claimed) await command(api, "mark", { job_id, delivery: result?.state === "sent" ? "sent" :
          result?.state === "rejected" ? "failed" : "uncertain" });
      }
    }
  }

  function register(api) {
    qq.registerOrigins(api, receive);
    api.on("before_tool_call", bind, { priority: 100 });
    let timer, active;
    function tick() {
      if (active || !timer || api.lifecycle?.signal?.aborted) return;
      const poll = () => sweep(api);
      active = Promise.resolve().then(() => api.lifecycle?.runInBackgroundContext ?
        api.lifecycle.runInBackgroundContext(poll) : poll()).catch(() => {
        api.logger?.warn?.("音乐点评后台回传检查失败");
      }).finally(() => { active = undefined; });
    }
    api.registerService({ id: "music-review-delivery", start() {
      if (timer) return;
      timer = setInterval(tick, 2500);
      timer.unref();
    }, async stop() {
      clearInterval(timer);
      timer = undefined;
      await active;
    } });
  }

  return { register, execute, sweep };
}
