import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import { createMusicReview, description, name, parameters } from "./music-review.js";
import { createQqCompletion } from "./qq-completion.js";

const music = createMusicReview(createQqCompletion());
const entry = defineToolPlugin({
  id: "music-review", name: "音乐点评", description,
  configSchema: { type: "object", additionalProperties: false, properties: { skillDir: { type: "string", minLength: 1 } } },
  tools: tool => [tool({ name, label: "后台音乐点评", description, parameters,
    factory: ({ api, toolContext }) => toolContext.sandboxed ? null :
      ({ name, label: "后台音乐点评", description, parameters,
      execute: (callId, args, signal) => music.execute(api, toolContext, callId, args, signal),
    }),
  })],
});
const registerTools = entry.register;
entry.register = api => { music.register(api); registerTools(api); };
export default entry;
