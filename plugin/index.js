import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { createMusicReview, description, name, parameters } from "./music-review.js";
import { createQqCompletion } from "./qq-completion.js";

const store = createPluginRuntimeStore({ pluginId: manifest.id, errorMessage: "Music review is not registered." });

export default definePluginEntry({
  id: manifest.id, name: manifest.name, description,
  configSchema: buildJsonPluginConfigSchema(manifest.configSchema),
  register(api) {
    const music = store.tryGetRuntime() ?? createMusicReview(createQqCompletion());
    store.setRuntime(music);
    music.register(api);
    api.registerTool(toolContext => {
      if (toolContext.sandboxed) return null;
      return { name, label: "后台音乐点评", description, parameters,
        execute: (callId, args, signal) => music.execute(api, toolContext, callId, args, signal),
      };
    }, { name });
  },
});
