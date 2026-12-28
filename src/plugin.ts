// The module OpenCode loads: package.json's `main` and its `./server` export
// name it. OpenCode 1 works with its `server` and OpenCode 2 with its `setup`.
// It must keep exactly one export, the default object: when a module has none,
// OpenCode 1 takes every export for a plugin and refuses the module at the
// first one that is not a function (packages/opencode/src/plugin/index.ts at
// v1.19.6). So a helper belongs beside this file, never in it. OpenCode 2 loads
// only the first plugin with one id, so the id is not the full plugin's `stride`.
import { StrideOpenCodeLitePlugin } from "./index";
import { setup } from "./v2";

export default { id: "stride-opencode-lite", server: StrideOpenCodeLitePlugin, setup };
