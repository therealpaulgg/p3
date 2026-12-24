import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const PRUNE_ENTRY = "p3-context-prune";
const MIN_LIST_CHARS = 500;
const MAX_LIST_ITEMS = 100;
const PREVIEW_CHARS = 120;

interface PruneState {
  pruned: Record<string, string>;
}

const PruneParams = Type.Object({
  action: Type.Union([Type.Literal("list"), Type.Literal("prune")], {
    description: "list: inspect the largest unpruned tool outputs in context; prune: replace stale tool outputs with short notes.",
  }),
  items: Type.Optional(Type.Array(Type.Object({
    tool_call_id: Type.String({ minLength: 1 }),
    note: Type.String({ minLength: 1, maxLength: 300, description: "Short replacement note capturing only what still matters." }),
  }), { minItems: 1, maxItems: MAX_LIST_ITEMS })),
});

function formatTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h${mins}m`;
  if (mins > 0) return `${mins}m${secs}s`;
  return `${secs}s`;
}

function toolResultText(message: ToolResultMessage): string {
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
}

function computeSessionCost(ctx: ExtensionContext): number {
  let total = 0;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message") continue;
    const msg = entry.message as { role?: string; usage?: { cost?: { total?: number } } };
    if (msg.role === "assistant" && typeof msg.usage?.cost?.total === "number") {
      total += msg.usage.cost.total;
    }
  }
  return total;
}

function formatMeter(ctx: ExtensionContext, sessionStartedAt: number, prunedCount: number): string {
  const usage = ctx.getContextUsage();
  const parts: string[] = [];
  if (usage && usage.tokens !== null) {
    const pct = usage.percent !== null ? ` (${Math.round(usage.percent)}%)` : "";
    parts.push(`ctx: ${formatTokens(usage.tokens)}/${formatTokens(usage.contextWindow)}${pct}`);
  }
  const cost = computeSessionCost(ctx);
  if (cost > 0) parts.push(`cost: $${cost.toFixed(2)}`);
  parts.push(`elapsed: ${formatDuration(Date.now() - sessionStartedAt)}`);
  if (prunedCount > 0) parts.push(`pruned: ${prunedCount}`);
  return `[meter] ${parts.join(" | ")}`;
}

function activeToolResultIds(ctx: ExtensionContext): Set<string> {
  const ids = new Set<string>();
  for (const entry of ctx.sessionManager.buildContextEntries()) {
    if (entry.type !== "message") continue;
    const msg = entry.message as { role?: string; toolCallId?: string };
    if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
      ids.add(msg.toolCallId);
    }
  }
  return ids;
}

export default function contextMeterExtension(pi: ExtensionAPI): void {
  const pruned = new Map<string, string>();
  let sessionStartedAt = Date.now();

  const restoreState = (ctx: ExtensionContext) => {
    pruned.clear();
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === "custom" && entry.customType === PRUNE_ENTRY && entry.data) {
        const data = entry.data as Partial<PruneState>;
        if (data.pruned && typeof data.pruned === "object") {
          for (const [id, note] of Object.entries(data.pruned)) {
            if (typeof note === "string") pruned.set(id, note);
          }
        }
        break;
      }
    }
  };

  const persistState = () => {
    const state: PruneState = { pruned: Object.fromEntries(pruned) };
    pi.appendEntry(PRUNE_ENTRY, state);
  };

  pi.on("session_start", (_event, ctx) => {
    sessionStartedAt = Date.now();
    restoreState(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreState(ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    if (pruned.size === 0) return;
    const activeIds = activeToolResultIds(ctx);
    let changed = false;
    for (const id of [...pruned.keys()]) {
      if (!activeIds.has(id)) {
        pruned.delete(id);
        changed = true;
      }
    }
    if (changed) persistState();
  });

  pi.on("context", (event) => {
    if (pruned.size === 0 || event.messages.length === 0) return;

    let changed = false;
    const next = event.messages.map((message) => {
      if ((message as { role?: string }).role === "toolResult") {
        const tr = message as ToolResultMessage;
        const note = pruned.get(tr.toolCallId);
        if (note !== undefined) {
          changed = true;
          return {
            ...tr,
            content: [{ type: "text" as const, text: `[pruned: ${note}]` }],
          };
        }
      }
      return message;
    });

    return changed ? { messages: next } : undefined;
  });

  // Append meter inside top-level tool_result so prior messages stay immutable and prompt-cache hits grow each turn.
  pi.on("tool_result", (event, ctx) => {
    if (event.parentToolCallId) return;
    const meter = formatMeter(ctx, sessionStartedAt, pruned.size);
    return {
      content: [...event.content, { type: "text" as const, text: `\n${meter}` }],
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });

  pi.registerTool({
    name: "context_prune",
    label: "Context Prune",
    description: "Inspect large past tool outputs in context (action=list) and replace stale ones with short notes (action=prune) to reclaim context before compaction. Batch prunes together: editing earlier messages invalidates prompt cache from the earliest edited message forward.",
    promptSnippet: "Inspect and prune stale tool outputs from context in batches",
    promptGuidelines: [
      "Only call context_prune in batches when context is heavy (e.g. >50% on [meter]) or after finishing a noisy subtask, since pruning earlier messages invalidates prompt cache from that point forward.",
    ],
    parameters: PruneParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.action === "list") {
        const items: { id: string; tool: string; chars: number; preview: string }[] = [];
        for (const entry of ctx.sessionManager.buildContextEntries()) {
          if (entry.type !== "message") continue;
          const msg = entry.message as { role?: string };
          if (msg.role !== "toolResult") continue;
          const tr = entry.message as ToolResultMessage;
          if (pruned.has(tr.toolCallId)) continue;
          const text = toolResultText(tr);
          if (text.length < MIN_LIST_CHARS) continue;
          const preview = text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
          items.push({ id: tr.toolCallId, tool: tr.toolName, chars: text.length, preview });
        }

        items.sort((a, b) => b.chars - a.chars);
        const top = items.slice(0, MAX_LIST_ITEMS);
        if (top.length === 0) {
          return {
            content: [{ type: "text", text: `No unpruned tool outputs >= ${MIN_LIST_CHARS} chars.` }],
            details: { count: 0 },
          };
        }

        const lines = top.map((item) =>
          `${item.id} | ${item.tool} | ${item.chars} chars | ${item.preview}`
        );
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { count: top.length, totalCandidates: items.length },
        };
      }

      if (!params.items?.length) {
        return {
          content: [{ type: "text", text: "items is required for action=prune" }],
          isError: true,
          details: {},
        };
      }

      const activeIds = activeToolResultIds(ctx);
      let added = 0;
      let skipped = 0;
      for (const item of params.items) {
        const note = item.note.trim();
        if (!note || !activeIds.has(item.tool_call_id)) {
          skipped++;
          continue;
        }
        pruned.set(item.tool_call_id, note);
        added++;
      }
      if (added > 0) persistState();

      const skippedSuffix = skipped > 0 ? ` (${skipped} unknown or empty skipped)` : "";
      return {
        content: [{ type: "text", text: `Pruned ${added} tool output${added === 1 ? "" : "s"}${skippedSuffix} (${pruned.size} total pruned in this session).` }],
        details: { added, skipped, totalPruned: pruned.size },
      };
    },
  });
}
