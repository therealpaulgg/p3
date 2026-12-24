import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const MODE = "p3-orchestrator";
export const PUBLISH = "publish_update";

export function orchestrating(ctx: ExtensionContext | undefined): boolean {
  if (ctx?.mode !== "tui") return false;
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "custom" && entry.customType === MODE) return entry.data === true;
  }
  return false;
}
