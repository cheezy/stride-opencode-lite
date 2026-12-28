// How a person sees that OpenCode loaded this plugin: while its hooks are
// registered, each shell command that OpenCode starts has this variable, and
// `printenv` prints it. A file could not say this, since one left by an earlier
// session would still be there when the plugin failed to load.
import { readFileSync } from "node:fs";

/** Not the full plugin's STRIDE_HOOKS_ACTIVE: its skills would take that for their own hooks. */
export const HOOKS_ACTIVE_ENV = "STRIDE_OPENCODE_LITE_HOOKS_ACTIVE";

const ownPackageJson = () => readFileSync(new URL("../package.json", import.meta.url), "utf8");

/** The plugin's version, or "unknown". Never empty, which means that the hooks are not loaded. */
export function hooksActiveValue(readPackageJson: () => string = ownPackageJson): string {
  try {
    const { version } = JSON.parse(readPackageJson()) as { version?: unknown };
    return typeof version === "string" && /^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(version) ? version : "unknown";
  } catch {
    return "unknown";
  }
}
