import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

// Opt in with a local SDK, installed music plugin, and venv containing the music engine.
const sdk = process.env.MUSIC_REVIEW_SDK_DIR;
const installed = process.env.MUSIC_REVIEW_PLUGIN_DIR;
const venv = process.env.MUSIC_REVIEW_VENV_DIR;
const here = fileURLToPath(new URL(".", import.meta.url));
const load = path => import(pathToFileURL(path).href);

async function runIngress() {
  const state = process.env.OPENCLAW_STATE_DIR;
  const skill = join(state, "music-understanding");
  const media = join(homedir(), ".openclaw", "media", "inbound");
  assert.equal(homedir(), process.env.OPENCLAW_HOME);
  await mkdir(media, { recursive: true });
  await cp(join(here, "..", "scripts"), join(skill, "scripts"), { recursive: true });
  await symlink(venv, join(skill, ".venv"), process.platform === "win32" ? "junction" : "dir");
  const python = join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const gate = spawn(python, ["-B", join(here, "hold-music-worker.py"), skill, media], {
    windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(gate, "exit");
  const lines = createInterface({ input: gate.stdout });
  let service;
  try {
    const first = await lines[Symbol.asyncIterator]().next();
    assert.equal(first.value, "ready", "background worker lock was not acquired");
    const cfg = {
      agents: { defaults: { workspace: state, skipBootstrap: true } },
      channels: { qqbot: { groups: { "*": { requireMention: false } } } },
    };
    await writeFile(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(cfg));
    const { initializeGlobalHookRunner } = await load(join(sdk, "dist/plugin-sdk/hook-runtime.js"));
    const { dispatchReplyWithBufferedBlockDispatcher: dispatch, finalizeInboundContext } =
      await load(join(sdk, "dist/plugin-sdk/reply-dispatch-runtime.js"));
    const { default: plugin } = await load(join(installed, "index.js"));
    const account = "test-account", group = "Music-Group", sender = "test-listener";
    const to = `qqbot:group:${group}`, sessionKey = `agent:main:qqbot:group:${group.toLowerCase()}`;
    const name = "music_review";
    const hooks = new Map(), typedHooks = [], replies = new Map(), completions = [], jobs = new Map();
    let toolFactory;
    const completion = Promise.withResolvers();
    plugin.register({
      id: plugin.id, config: cfg, registrationMode: "full", pluginConfig: { skillDir: skill },
      on(hookName, handler, options) {
        hooks.set(hookName, handler);
        typedHooks.push({ pluginId: plugin.id, hookName, handler, source: "test", ...options });
      },
      registerTool(factory, { name: toolName }) { if (toolName === name) toolFactory = factory; },
      registerService(registered) { service = registered; },
      logger: { warn: msg => console.warn(msg) },
      runtime: { config: { current: () => cfg }, channel: { outbound: {
        async loadAdapter(channel) {
          assert.equal(channel, "qqbot");
          return { async sendText(payload) {
            assert.equal(payload.to, to);
            assert.equal(payload.accountId, account);
            assert.equal(payload.sessionKey, sessionKey);
            completions.push({ id: payload.replyToId, text: payload.text });
            if (completions.length === 2) completion.resolve();
            return { messageId: `ack-${payload.replyToId}` };
          } };
        },
      } } },
    });
    assert.equal(typeof toolFactory, "function");
    initializeGlobalHookRunner({ plugins: [{ id: plugin.id, status: "loaded" }], typedHooks, hooks: [] });
    await service.start({ config: cfg, stateDir: state, workspaceDir: state });

    async function push(id, body, { file, voice = false, user = sender, params } = {}) {
      const ctx = finalizeInboundContext({
        Provider: "qqbot", Surface: "qqbot", OriginatingChannel: "qqbot", OriginatingTo: to,
        From: to, To: to, ChatType: "group", GroupSubject: group, SenderId: user, AccountId: account,
        SessionKey: sessionKey, MessageSid: id, MessageSidFull: id, Timestamp: Date.now(),
        Body: body, RawBody: body, BodyForAgent: body, WasMentioned: true, CommandAuthorized: true,
        ...(voice && { Transcript: body }),
        ...(file && { MediaStaged: true, media: [{ kind: "audio", path: join(media, file),
          contentType: "audio/wav", messageId: id, ...(voice && { transcribed: true }) }] }),
      });
      return dispatch({ ctx, cfg, dispatcherOptions: { async deliver({ text }) { if (text) replies.set(id, text); } },
        // Substitute the model. Both incoming messages and ordinary replies still use the native dispatcher.
        replyResolver: async (input) => {
          if (!params) return { text: "ordinary reply" };
          if (voice) assert.equal(input.Transcript, body);
          const runId = `run-${id}`, callId = `call-${id}`;
          const requester = { channel: "qqbot", accountId: account, senderId: user };
          const context = { sessionKey, runId, channel: "qqbot", accountId: account, senderId: user, trigger: "user" };
          const digest = createHash("sha256").update(JSON.stringify(["qqbot", account, to, id])).digest("hex");
          await hooks.get("before_prompt_build")({ currentUserMessageId: `channel-user:v1:${digest}`,
            currentUserMessage: body, prompt: body, messages: [] }, context);
          const guard = await hooks.get("before_tool_call")({ runId, toolCallId: callId, toolName: name, params },
            { ...context, requester });
          assert.ok(!guard?.block, guard?.blockReason);
          const tool = toolFactory({ agentId: "main", sessionKey, runId, requesterSenderId: user,
            requester, deliveryContext: { channel: "qqbot", to, accountId: account } });
          const result = await tool.execute(callId, params, new AbortController().signal);
          assert.equal(result.details.state, "queued");
          jobs.set(id, result.details.job_id);
          return { text: result.content[0].text };
        },
      });
    }
    const songQuestion = "请评价这首歌的响度";
    await push("song-share", songQuestion, { file: "song.wav", params: { question: songQuestion } });
    assert.match(replies.get("song-share"), new RegExp(jobs.get("song-share")));
    await push("ordinary", "还有人在吗？");
    assert.equal(replies.get("ordinary"), "ordinary reply");
    const voiceQuestion = "刚才那首歌的响度怎么样？";
    await push("voice-request", voiceQuestion, { file: "voice.wav", voice: true,
      params: { usePrevious: true, question: voiceQuestion } });
    assert.notEqual(jobs.get("song-share"), jobs.get("voice-request"));
    assert.deepEqual(completions, []);
    gate.stdin.end("x");
    const [exitCode] = await exited;
    assert.equal(exitCode, 0);
    await completion.promise;
    assert.deepEqual(completions.map(r => r.id).sort(), ["song-share", "voice-request"]);
    for (const { text } of completions) {
      // The spoken question lasted 3 seconds. Both requests must have analyzed the 7-second song.
      assert.match(text, /00:00–00:07/u);
      assert.match(text, /LUFS|dBFS/u);
    }
  } finally {
    gate.stdin.end();
    await exited;
    await service?.stop({});
    lines.close();
  }
}

if (process.argv[2] === "--ingress") {
  const watchdog = setTimeout(() => { console.error("Music ingress timed out"); process.exit(2); }, 145_000);
  try { await runIngress(); } finally { clearTimeout(watchdog); }
} else {
  const skip = !sdk || !installed || !venv ? "Set MUSIC_REVIEW_SDK_DIR, MUSIC_REVIEW_PLUGIN_DIR, MUSIC_REVIEW_VENV_DIR" : false;
  test("same-group chat replies before a queued music review; transcribed follow-up targets the earlier song",
    { skip }, async () => {
      const home = await mkdtemp(join(tmpdir(), "music-review-ingress-"));
      try {
        await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), "--ingress"], {
          windowsHide: true, timeout: 160_000,
          env: { ...process.env, HOME: home, USERPROFILE: home, OPENCLAW_HOME: home, OPENCLAW_STATE_DIR: home,
            OPENCLAW_CONFIG_PATH: join(home, "openclaw.json"), OPENCLAW_DISABLE_BONJOUR: "1",
            MUSIC_UNDERSTANDING_JOB_STORE: join(home, "jobs"), MUSIC_REVIEW_SDK_DIR: resolve(sdk),
            MUSIC_REVIEW_PLUGIN_DIR: resolve(installed), MUSIC_REVIEW_VENV_DIR: resolve(venv),
            PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
        });
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 3 });
      }
    });
}
