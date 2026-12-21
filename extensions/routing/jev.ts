import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Jev model for display activity and peer-message interruption; subagent routing uses the configurable classifier in classifier.ts. */
export async function getJevModel(ctx: ExtensionContext, signal: AbortSignal) {
  const models = await ctx.modelRegistry.getAvailableOfType("classifier", "typesafe", { signal });
  const jev = models.find((model) => model.provider === "typesafe" && model.id === "jev-latest");
  if (jev) return jev;
  const cloudflareModels = await ctx.modelRegistry.getAvailableOfType("classifier", "cloudflare-workers-ai", { signal });
  return cloudflareModels.find((model) => model.provider === "cloudflare-workers-ai" && model.id === "typesafe/jev");
}

const MAX_TEXT = 2_000;

export function scrub(text: string): string {
  let result = text.slice(0, MAX_TEXT)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,})\b/g, "[redacted]")
    .replace(/\b(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/\b(password|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, "$1=[redacted]");
  for (const [name, value] of Object.entries(process.env)) {
    if (/(TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL)/i.test(name) && value && value.length >= 12) {
      result = result.replaceAll(value, "[redacted]");
    }
  }
  return result;
}
