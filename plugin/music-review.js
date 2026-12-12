import { AsyncResource } from "node:async_hooks";
import { watch } from "node:fs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sameQqScope } from "./qq-completion.js";
import { renderJob } from "./render.js";

export const name = "music_review";
export const description = "用真实音频进行后台音乐点评，结果发回原 QQ 会话。当前只有一个音频附件或歌曲链接时传 question 即可；明确指向同一发送者刚分享的录音时传 question 和 usePrevious: true。多个来源用 sources 选择 attachment 序号或原消息链接，不能传文件名或路径。";
const scopeFields = ["sessionKey", "accountId", "senderId"];
const receiptKey = route => JSON.stringify([...scopeFields.map(field => route[field]), route.replyToId]);
const fileLimit = 150 * 1024 * 1024;
const lifetime = 20 * 60_000;
const activePollMs = 2_500;
const idlePollMs = 15_000;
const jobIdPattern = "^[0-9a-fA-F]{32}$";
const jobIdRegex = new RegExp(jobIdPattern, "u");
const id = value => typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\s\x00-\x1f]/u.test(value);
const audioExtension = /\.(?:mp3|aac|flac|wav|m4a|ogg|oga|opus|amr|silk|slk|slac|aiff|wma|wv|mp4|mkv|webm|mov)$/iu;
const videoExtension = /\.(?:mp4|mkv|webm|mov)$/iu;
const biliVideoLink = /^https?:\/\/(?:(?:bilibili\.com|www\.bilibili\.com|m\.bilibili\.com)\/video\/|b23\.tv\/)/u;
const linkPattern = /https?:\/\/[^\s<>"'`\u2e80-\u9fff【】《》“”‘’（）。，、！？；：]+/giu;
const string = maxLength => ({ type: "string", minLength: 1, maxLength });

export const parameters = {
  type: "object", additionalProperties: false,
  properties: {
    jobId: { type: "string", pattern: jobIdPattern, description: "只查询已提交的本会话任务号，32 位十六进制，大小写均可。" },
    question: { ...string(400), description: "要点评的内容，如时长、整体响度或节奏，单一来源无需另填 sources。" },
    usePrevious: { type: "boolean", description: "明确引用同一发送者此前的歌曲时使用。忽略当前口述点评请求的录音附件。" },
    start: { type: "number", minimum: 0, maximum: 86400, description: "选段起点，单位为秒。用户要求前 N 秒时传 0。" },
    end: { type: "number", minimum: 2, maximum: 86400, description: "选段终点，单位为秒。用户要求前 N 秒时传 N。" },
    sources: {
      type: "array", minItems: 1, maxItems: 3,
      description: "多附件或需指定来源时填写。每项用 attachment 序号、用户发来的 url 或 title，不能传 path。",
      items: {
        type: "object", additionalProperties: false,
        properties: {
          attachment: { type: "integer", minimum: 1, maximum: 3, description: "当前或同一发送者刚才分享的附件序号，从 1 开始。只有一个附件时可省略 sources。不要传文件路径。" },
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

function netEaseRouteId(song) {
  const match = /^\/(?:m\/)?song(?:\/([1-9][0-9]{0,15}))?\/?$/u.exec(song.pathname);
  if (!match) return;
  const ids = song.searchParams.getAll("id");
  const id = match[1] ?? ids[0];
  if (/^[1-9][0-9]{0,15}$/u.test(id ?? "") && ids.length <= 1 && (!ids.length || ids[0] === id)) return id;
}

function canonicalNetEaseSongLink(value) {
  if (!value) return;
  const url = new URL(value);
  if (!["music.163.com", "y.music.163.com"].includes(url.hostname)) {
    if (url.hostname === "163cn.tv" && /^\/[A-Za-z0-9_-]{2,64}\/?$/u.test(url.pathname))
      return `https://163cn.tv${url.pathname.replace(/\/$/u, "")}`;
    return;
  }
  if (url.hash.startsWith("#//") || url.hash.includes("\\")) return;
  const fragment = url.hash.startsWith("#/");
  const id = netEaseRouteId(fragment ? new URL(url.origin + url.hash.slice(1)) : url);
  if (!id) return;
  if (fragment) {
    const ids = url.searchParams.getAll("id");
    if (ids.length > 1 || (ids.length && ids[0] !== id)) return;
    if (url.pathname !== "/" && netEaseRouteId(url) !== id) return;
  }
  return `https://music.163.com/song?id=${id}`;
}

function openingSeconds(content) {
  if (content.length > 1200) return;
  const original = content.split(/\r?\n\[(?:Quoted message|Merged messages) begins\]/iu, 1)[0];
  const text = original.replace(linkPattern, " ").normalize("NFKC");
  if (/[「」『』“”"‘’]|不要|别(?:分析|点评|测|听|看)|不[必用]|不只|不是|而非|而是|改(?:成|为)|或者|还是|全曲|整首|整段|(?:^|\s)or(?:\s|$)/iu.test(text) ||
      (text.match(/\d+(?:\.\d+)?\s*(?:秒|分钟)/gu) || []).length !== 1) return;
  const match = /(?:^|[，,。；;！!？?\n])\s*(?:请(?:帮我)?|帮我)?\s*(?:分析|点评|测(?:量|一下)?|听(?:一下|听)?)(?:\s*这(?:一)?(?:首|段|条)(?:网易云)?(?:歌曲|音乐|音频|录音|歌)?(?:的)?)?\s*前\s*([0-9]{1,5})\s*秒(?!\s*(?:以后|之后|之外|以外|起|至|到|或|内外))/u.exec(text);
  const seconds = Number(match?.[1]);
  if (seconds >= 2 && seconds <= 86400) return seconds;
}

function mediaFrom(event, route) {
  if (event.mediaStagingPending === true || event.metadata?.mediaStagingPending === true || !Array.isArray(event.media)) return [];
  const files = new Map();
  for (const item of event.media) {
    if (typeof item?.path !== "string" || item.messageId && item.messageId !== route.replyToId) continue;
    const mime = String(item.contentType || item.mimeType || "").toLowerCase();
    const audio = mime.startsWith("audio/");
    if (!audio && !audioExtension.test(item.path)) continue;
    const video = !audio && (item.kind === "video" || mime.startsWith("video/") || videoExtension.test(item.path));
    files.set(item.path, { path: item.path, video: video && files.get(item.path)?.video !== false });
    if (files.size === 3) break;
  }
  return [...files.values()];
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
  const wakeDelivery = new WeakMap();
  const deliveryCursor = new WeakMap();
  const openingRanges = new Map();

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
    const shares = event.metadata?.qqMediaShareLinks;
    if (Array.isArray(shares) && shares.length === 1 && shares[0]?.provider === "netease") {
      const card = normalizedLink(shares[0].url ?? "");
      if (card && canonicalNetEaseSongLink(card) === card) {
        for (let index = links.length - 1; index >= 0; index--) {
          if (canonicalNetEaseSongLink(links[index]) === card) links.splice(index, 1);
        }
        links.push(card);
      }
    }
    const seconds = wrapped ? undefined : openingSeconds(content);
    if (seconds !== undefined) remember(openingRanges, receiptKey(route), { seconds });
    if (files.length || links.length) {
      const prior = inbox.get(receiptKey(route));
      remember(inbox, receiptKey(route), { route, files: files.length ? files : prior?.files ?? [],
        links: links.length ? links : prior?.links ?? [] });
    }
  }

  function collectSources(route, explicit, previous) {
    const current = inbox.get(receiptKey(route));
    const recent = [...inbox.values()].reverse().filter(item => sameQqScope(item.route, route) && now() - item.at < lifetime);
    const history = recent.filter(item => item !== current && item.route.receivedAt <= route.receivedAt);
    // An intervening video should not displace the most recent audio share.
    const hasAudio = item => item.links.some(link => !biliVideoLink.test(link)) || item.files.some(file => !file.video);
    const prior = [...history.filter(hasAudio), ...history.filter(item => !hasAudio(item))];
    const selected = !previous && current && now() - current.at < lifetime ? [current, ...prior] : prior;
    if (explicit) return {
      files: [...new Set(selected.flatMap(item => item.files.map(file => file.path)))].slice(0, 3),
      links: [...new Set(selected.flatMap(item => item.links))].slice(0, 12),
    };
    const first = selected[0];
    return first ? { files: first.files.map(file => file.path), links: first.links } : { files: [], links: [] };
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
    const pending = bindings.get(callId);
    if (pending) {
      // Native PreToolUse and the dynamic tool wrapper can check one call twice.
      // Reuse its original expiry, route and arguments. Only execute consumes it.
      if (now() - pending.at < lifetime && pending.sessionKey === ctx.sessionKey &&
          pending.sessionId === ctx.sessionId && isDeepStrictEqual(pending.route, route) &&
          isDeepStrictEqual(pending.args, event.params)) return;
      return { block: true, blockReason: "这次工具调用已经绑定。" };
    }
    remember(bindings, callId, {
      route, sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, args: structuredClone(event.params),
    });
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
        const requested = normalizedLink(clean(value.url, 2048));
        const song = canonicalNetEaseSongLink(requested);
        const url = available.links.find(link => link === requested || (song && canonicalNetEaseSongLink(link) === song));
        if (!url) throw new Error("请在当前 QQ 会话发送这首歌的公开链接。");
        return { url };
      }
      return { title: clean(value.title, 160), ...(value.artist === undefined ? {} : { artist: clean(value.artist, 160) }) };
    }));
  }

  async function execute(api, context, callId, params = {}, signal) {
    const bound = bindings.get(callId);
    if (!bound || now() - bound.at >= lifetime || !qq.matchesInvocation(bound, context) ||
        !isDeepStrictEqual(params, bound.args))
      throw new Error("请在原 QQ 会话提交音乐点评。");
    bindings.delete(callId);
    const { route } = bound;
    signal?.throwIfAborted();
    context.assertInvocationCurrent?.();
    if (params.jobId !== undefined) {
      if (Object.keys(params).length !== 1 || typeof params.jobId !== "string" || !jobIdRegex.test(params.jobId))
        throw new Error("请只填写当前会话的音乐点评任务号。");
      const job = await command(api, "status", { job_id: params.jobId.toLowerCase() });
      if (!job.ok || !sameQqScope(job.route, route)) throw new Error("当前会话没有这个点评任务。");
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
    const dedupe = createHash("sha256").update(JSON.stringify([route.sessionKey, route.accountId, route.senderId, route.replyToId])).digest("hex");
    const opening = end === undefined && (start === undefined || start === 0) ? openingRanges.get(receiptKey(route)) : undefined;
    const requestedEnd = opening && now() - opening.at < lifetime ? opening.seconds : end;
    const result = await command(api, "submit", { key: dedupe, sources: chosen, start, end: requestedEnd,
      question: question === undefined ? undefined : clean(question, 400), route });
    if (!result.ok || !id(result.job_id)) throw new Error(result.error || "后台音乐任务提交失败。");
    wakeDelivery.get(api)?.(result.duplicate ? undefined : result.job_id);
    const text = result.duplicate ? `音乐点评已登记，任务号 ${result.job_id}。` :
      `已提交后台音乐点评，任务号 ${result.job_id}，结束后会发回当前 QQ 会话。`;
    return { content: [{ type: "text", text }], details: { job_id: result.job_id, state: result.state } };
  }

  async function sweep(api) {
    const after = deliveryCursor.get(api);
    const list = await command(api, "notifications", after ? { after } : {});
    if (typeof list.next_after === "string" && /^[0-9a-f]{32}$/u.test(list.next_after))
      deliveryCursor.set(api, list.next_after);
    else deliveryCursor.delete(api);
    if (!list.ok) return true;
    let progressed = false, failed = false;
    for (const { job_id, route } of list.jobs || []) {
      if (!id(job_id) || !route) continue;
      let claimed = false;
      let result;
      try {
        result = await qq.deliver(api, route, async () => {
          const claim = await command(api, "claim", { job_id });
          claimed = claim.ok && claim.claimed === true;
          progressed ||= claimed;
          const job = claim.job;
          if (!claimed || !job || job.job_id !== job_id || !job.route ||
              receiptKey(job.route) !== receiptKey(route) || job.route.to !== route.to) return;
          return renderJob(job);
        });
      } catch {
        failed = true;
      }
      if (claimed) {
        try {
          await command(api, "mark", { job_id, delivery: result?.state === "sent" ? "sent" :
            result?.state === "rejected" ? "failed" : "uncertain" });
        } catch {
          // An unreconciled claim cannot be sent again by a later sweep.
          failed = true;
        }
      }
    }
    if (failed) api.logger?.warn?.("部分音乐点评后台回传检查失败");
    // Legacy workers do not paginate. Keep their existing cadence.
    if (!Object.hasOwn(list, "next_after")) return list.active !== false || Boolean(list.jobs?.length);
    return list.active !== false || deliveryCursor.has(api) || progressed;
  }

  function register(api) {
    qq.registerOrigins(api, receive);
    api.on("before_tool_call", bind, { priority: 100 });
    let timer, active;
    let started = false, idle = false, submittedDuringPoll = false;

    // Advisory only. The ordinary SQLite cursor, route binding and claim gate own delivery.
    // One coalesced early sweep at most per new submission. No subscription when idle.
    const credits = new Set();
    let monitor, notify, due = Infinity, hintDuringPoll = false;
    function cancelScheduling() {
      started = false;
      api.lifecycle?.signal?.removeEventListener("abort", cancelScheduling);
      if (wakeDelivery.get(api) === notify) wakeDelivery.delete(api);
      notify = undefined;
      clearTimeout(timer);
      submittedDuringPoll = false;
      closeHints();
    }
    function closeHints() {
      const previous = monitor;
      monitor = undefined;
      credits.clear();
      hintDuringPoll = false;
      try { previous?.close(); } catch { /* polling remains available */ }
    }
    function armHint(jobId) {
      if (!started || !jobIdRegex.test(jobId)) return;
      if (credits.size < 8) credits.add(jobId);
      if (monitor) return;
      const store = process.env.MUSIC_UNDERSTANDING_JOB_STORE ||
        join(homedir(), ".local", "share", "openclaw-music-jobs");
      if (!isAbsolute(store)) { closeHints(); return; }
      try {
        const watcher = watch(join(store, "worker.lock"), { persistent: false }, event => {
          if (watcher !== monitor || !started || api.lifecycle?.signal?.aborted) return;
          if (event !== "change") { closeHints(); return; }
          if (!credits.size || hintDuringPoll || (!active && due - performance.now() <= 40)) return;
          credits.delete(credits.values().next().value);
          if (active) hintDuringPoll = true;
          else schedule(40);
        });
        monitor = watcher;
        watcher.on("error", () => { if (monitor === watcher) closeHints(); });
      } catch { closeHints(); }
    }

    function schedule(delay) {
      idle = delay === idlePollMs;
      if (idle) closeHints();
      due = performance.now() + delay;
      clearTimeout(timer);
      timer = setTimeout(tick, delay);
      timer.unref();
    }

    function wake(jobId) {
      if (!started || api.lifecycle?.signal?.aborted) return;
      if (jobId) armHint(jobId);
      if (active) submittedDuringPoll = true;
      else if (idle) schedule(activePollMs);
    }

    function tick() {
      if (!started || api.lifecycle?.signal?.aborted) return;
      let needsFastPoll = true;
      const poll = () => sweep(api);
      active = Promise.resolve().then(() => api.lifecycle?.runInBackgroundContext ?
        api.lifecycle.runInBackgroundContext(poll) : poll()).then(result => {
        needsFastPoll = result !== false;
      }).catch(() => {
        api.logger?.warn?.("音乐点评后台回传检查失败");
      }).finally(() => {
        active = undefined;
        if (started && !api.lifecycle?.signal?.aborted)
          schedule(hintDuringPoll ? 40 : needsFastPoll || submittedDuringPoll ? activePollMs : idlePollMs);
        hintDuringPoll = false;
        submittedDuringPoll = false;
      });
    }
    api.registerService({ id: "music-review-delivery", start() {
      if (started || api.lifecycle?.signal?.aborted) return;
      started = true;
      // Dispatch scheduling must not retain the submitting QQ request.
      const detached = api.lifecycle?.runInBackgroundContext
        ? jobId => api.lifecycle.runInBackgroundContext(() => wake(jobId))
        : AsyncResource.bind(wake);
      notify = jobId => {
        try { Promise.resolve(detached(jobId)).catch(() => {}); }
        catch { /* the submitted job is durable and normal polling remains armed */ }
      };
      wakeDelivery.set(api, notify);
      api.lifecycle?.signal?.addEventListener("abort", cancelScheduling, { once: true });
      if (active) submittedDuringPoll = true;
      else schedule(activePollMs);
    }, async stop() {
      cancelScheduling();
      await active;
    } });
  }

  return { register, execute, sweep };
}
