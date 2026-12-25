import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface Limit { name: string; usedPercent: number; resetsAt?: number }

const TIMEOUT_MS = 15_000;

async function fetchJson(ctx: ExtensionContext, provider: string, url: string, headers: Record<string, string> = {}): Promise<any> {
  const token = await ctx.modelRegistry.getApiKeyForProvider(provider);
  if (!token) throw new Error("not signed in");
  const response = await fetch(url, { headers: { ...headers, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const windowName = (seconds: number) => seconds >= 604_800 ? "weekly" : `${Math.round(seconds / 3600)}-hour`;

async function claude(ctx: ExtensionContext): Promise<Limit[]> {
  const usage = await fetchJson(ctx, "anthropic", "https://api.anthropic.com/api/oauth/usage", { "anthropic-beta": "oauth-2025-04-20" });
  return (usage.limits ?? []).map((limit: any) => ({
    name: [limit.group === "session" ? "5-hour" : limit.group, limit.scope?.model?.display_name].filter(Boolean).join(", "),
    usedPercent: limit.percent,
    resetsAt: Date.parse(limit.resets_at),
  }));
}

async function codex(ctx: ExtensionContext): Promise<Limit[]> {
  const usage = await fetchJson(ctx, "openai-codex", "https://chatgpt.com/backend-api/wham/usage");
  return [usage.rate_limit?.primary_window, usage.rate_limit?.secondary_window].filter(Boolean).map((window: any) => ({
    name: windowName(window.limit_window_seconds), usedPercent: window.used_percent, resetsAt: window.reset_at * 1000,
  }));
}

async function antigravity(pi: ExtensionAPI): Promise<Limit[]> {
  const result = await pi.exec("agy", ["usage", "--json"], { timeout: TIMEOUT_MS });
  if (result.code !== 0) throw new Error("agy usage failed; is agy installed and signed in?");
  return JSON.parse(result.stdout).command.data.groups.flatMap((group: any) => group.buckets.map((bucket: any) => ({
    name: `${bucket.window === "5h" ? "5-hour" : bucket.window}, ${group.name}`,
    usedPercent: (1 - bucket.remaining_fraction) * 100,
    resetsAt: Date.parse(bucket.reset_time),
  })));
}

export function formatLimit({ name, usedPercent, resetsAt }: Limit, now = Date.now()): string {
  if (!Number.isFinite(usedPercent)) return `- ${name}: not reported`;
  const minutes = Math.max(0, Math.round((resetsAt! - now) / 60_000));
  const reset = resetsAt ? `, resets in ${minutes >= 1440 ? `${Math.floor(minutes / 1440)}d ${Math.floor(minutes % 1440 / 60)}h` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`}` : "";
  return `- ${name}: ${Math.round(usedPercent)}% used, ${Math.round(100 - usedPercent)}% left${reset}`;
}

export default function usageLimits(pi: ExtensionAPI) {
  pi.registerTool({
    name: "usage_limits",
    label: "Usage Limits",
    description: "Show how much of the user's subscription limits is used, and when they reset, for Claude (anthropic), OpenAI Codex (openai-codex) and Antigravity (agy). Reads the accounts signed in on this machine; costs no model usage.",
    promptGuidelines: ["Check usage_limits before starting several agents or a long run, and prefer a provider with room. Tell the user when a limit that the work depends on is nearly used up."],
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      const providers: Array<[string, Promise<Limit[]>]> = [["Claude", claude(ctx)], ["OpenAI Codex", codex(ctx)], ["Antigravity", antigravity(pi)]];
      const results = await Promise.allSettled(providers.map(([, limits]) => limits));
      const text = results.map((result, index) => {
        const name = providers[index][0];
        if (result.status === "rejected") return `${name}: unavailable (${result.reason instanceof Error ? result.reason.message : String(result.reason)})`;
        return [name, ...(result.value.length ? result.value.map((limit) => formatLimit(limit)) : ["- no limits reported"])].join("\n");
      }).join("\n\n");
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  });
}
