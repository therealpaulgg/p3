import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { mux, selfIdentity } from "./routing/mux.ts";
import { canMessage, peerIdentity } from "./routing/peer-links.ts";
import { showActivity } from "./routing/orchestrator-activity.ts";
import { MODE, orchestrating } from "./routing/orchestrator-state.ts";

const PUBLISH = "publish_update";
const instructions = `Orchestrator mode is ON. You are the user's single point of contact for connected agents.
Answer the user's questions naturally in chat. Keep the conversation on topic. Do not narrate tool calls, handoffs, routine checks or retries.
On background turns, finish with publish_update alone, normally without text. Include text only for significant findings, milestones, corrections or decisions that need the user. Group related news. Lead with the topic and outcome. Do not repeat published updates in chat.`;
const chatMessage = (label: string, text: string) => `**${label}**  ────────────\n\n${text}`;
const silent = () => ({ render: () => [], invalidate() {} });
const backgroundTypes = new Set(["peer agent message", "github-pr-update", "github-pr-milestone", "bash-job-complete",
  "subagent-completion", "subagent-question", "subagent-message", "subagent-notification"]);

async function peerStatus(pi: ExtensionAPI, pane: string): Promise<string> {
  const agents = await mux().listAgents(pi);
  const self = peerIdentity(agents?.find(agent => agent.paneId === pane), pane);
  const counts = new Map<string, number>();
  let total = 0;
  for (const agent of agents ?? []) {
    if (agent.kind !== "pi" || !agent.paneId || !agent.terminalId || agent.paneId === pane || agent.status === "exited") continue;
    if (!canMessage(self, peerIdentity(agent, agent.paneId))) continue;
    const state = agent.status === "idle" ? "waiting" : agent.status;
    counts.set(state, (counts.get(state) ?? 0) + 1);
    total++;
  }
  return [`${total} connected`, ...Array.from(counts, ([state, count]) => `${count} ${state}`)].join(" · ");
}

export default function orchestrator(pi: ExtensionAPI) {
  if (!("registerToolRenderer" in pi) || typeof pi.registerToolRenderer !== "function") return;
  let enabled = false;
  let direct = false;
  let background = false;
  let stopStatus: (() => void) | undefined;

  function apply(ctx: ExtensionContext, on: boolean) {
    stopStatus?.();
    enabled = on;
    direct = background = false;
    const tools = pi.getActiveTools();
    if (on !== tools.includes(PUBLISH)) pi.setActiveTools(on ? [...tools, PUBLISH] : tools.filter(name => name !== PUBLISH));
    if (!on) return;
    ctx.ui.setHiddenThinkingLabel("");
    ctx.ui.setStatus(MODE, "Orchestrator");
    const { id, backend } = selfIdentity();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async (pane: string) => {
      const status = await peerStatus(pi, pane).catch(() => "peer status unavailable");
      if (stopped) return;
      ctx.ui.setStatus(MODE, `Orchestrator · ${status}`);
      timer = setTimeout(() => void refresh(pane), 10000);
      timer.unref();
    };
    if (id && backend) void refresh(id);
    stopStatus = () => {
      stopped = true;
      clearTimeout(timer);
      ctx.ui.setStatus(MODE, undefined);
      ctx.ui.setHiddenThinkingLabel();
      stopStatus = undefined;
    };
  }

  pi.on("session_start", (_event, ctx) => apply(ctx, orchestrating(ctx)));
  pi.on("session_tree", (_event, ctx) => apply(ctx, orchestrating(ctx)));
  pi.on("session_shutdown", () => stopStatus?.());
  pi.registerCommand("orchestrator", {
    description: "Toggle quiet coordination in this Pi session",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui") return;
      pi.appendEntry(MODE, !enabled);
      apply(ctx, !enabled);
      ctx.ui.notify(enabled ? "Orchestrator on · /activity for details" : "Orchestrator off", "info");
    },
  });
  pi.registerCommand("activity", {
    description: "Browse this session’s messages and tool activity",
    async handler(_args, ctx) { if (ctx.mode === "tui") await showActivity(ctx); },
  });

  pi.on("before_agent_start", event => {
    if (enabled) return { systemPrompt: `${event.systemPrompt}\n\n${instructions}` };
  });
  pi.registerMarkdownTransformer((text, ctx) => {
    if (!enabled) return text;
    if (ctx.messageType === "assistant-thinking") return "";
    return ctx.messageType === "assistant" && text.trim() ? chatMessage("Reply", text) : text;
  });

  type Renderers = Pick<ToolDefinition, "renderShell" | "renderCall" | "renderResult">;
  pi.registerToolRenderer((name: string, next: () => Renderers | undefined) =>
    enabled && name !== PUBLISH ? { renderShell: "self", renderCall: silent, renderResult: silent } : next());

  pi.registerTool({
    name: PUBLISH, label: "Update", defaultActive: false,
    description: "End a background turn. Call alone with {} to finish silently (the default), or include text for one concise user-facing update. Never use to answer a direct user prompt.",
    parameters: Type.Object({ text: Type.Optional(Type.String({ minLength: 1 })) }),
    async execute(_id, { text }) {
      if (!enabled || direct || !background) throw new Error("Answer direct requests in chat. This tool is for background turns only.");
      const update = text?.trim();
      return { content: [{ type: "text", text: update ? "Update published." : "Finished silently." }],
        details: { text: update }, terminate: true };
    },
    renderShell: "self", renderCall: silent,
    renderResult(result) {
      return result.details?.text ? new Markdown(chatMessage("Update", result.details.text), 1, 0, getMarkdownTheme()) : silent();
    },
  });

  pi.on("message_start", ({ message }) => {
    if (message.role === "user") direct = true;
    if (message.role === "custom" && backgroundTypes.has(message.customType)) background = true;
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant" && message.stopReason === "stop") direct = background = false;
  });
  pi.on("agent_end", () => { direct = background = false; });
  pi.on("context", ({ messages }) => {
    if (!enabled || direct || !background) return;
    const index = messages.findLastIndex(m => m.role === "custom" && backgroundTypes.has(m.customType));
    const trigger = messages[index];
    if (trigger?.role !== "custom" || typeof trigger.content !== "string") return;
    const copy = messages.slice();
    copy[index] = { ...trigger, content: `${trigger.content}\n\nBackground coordination, not a user request. Do not reply in chat. Finish by calling publish_update alone with {} for silence, or text only for a significant update.` };
    return { messages: copy };
  });
}
