import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { redactSensitiveText } from "../advisor/context.ts";
import { mux, selfIdentity, type MuxAgent } from "./mux.ts";
import { canMessage, linkedFarAgents, peerIdentity } from "./peer-links.ts";

const clean = (text: string) => redactSensitiveText(stripVTControlCharacters(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " "));
const preview = (text: string) => clean(text.slice(0, 500)).replace(/\s+/g, " ").trim();
const pad = (text: string, width: number) => {
  const clipped = truncateToWidth(text, width);
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
};

export async function connectedPeers(pi: ExtensionAPI, pane: string) {
  const agents = await mux().listAgents(pi);
  if (!agents) throw new Error("Peer status unavailable");
  const self = peerIdentity(agents.find(agent => agent.paneId === pane), pane);
  const local = agents.filter(agent => agent.kind === "pi" && agent.paneId && agent.terminalId && agent.paneId !== pane &&
    agent.status !== "exited" && canMessage(self, peerIdentity(agent, agent.paneId)));
  return [...local, ...linkedFarAgents(self)];
}

type Note = { time: string; incoming: boolean; text: string };
function peerHistory(ctx: ExtensionContext) {
  const names = new Map<string, string>();
  const notes = new Map<string, Note[]>();
  const sent = new Map<string, string>();
  for (const entry of ctx.sessionManager.getBranch()) {
    let pane: string | undefined;
    let text: string | undefined;
    if (entry.type === "custom_message" && entry.customType === "peer agent message" && typeof entry.content === "string") {
      pane = (entry.details as { senderPane?: string })?.senderPane;
      const [, ...parts] = entry.content.split("\n\n");
      if (parts.at(-1)?.startsWith("Reply to ")) parts.pop();
      text = parts.join("\n\n");
    } else if (entry.type === "message") {
      const msg = entry.message;
      if (msg.role === "assistant") {
        for (const part of msg.content) {
          if (part.type === "toolCall" && part.name === "message_agent" && typeof part.arguments.text === "string") {
            sent.set(part.id, part.arguments.text);
          }
        }
      }
      if (msg.role !== "toolResult" || msg.isError) continue;
      if (msg.toolName === "workspace_agent") {
        const info = msg.details as { paneId?: string; work?: { description: string } };
        if (info?.paneId && info.work?.description) names.set(info.paneId, info.work.description);
      } else if (msg.toolName === "message_agent") {
        pane = (msg.details as { recipientPane?: string })?.recipientPane;
        text = sent.get(msg.toolCallId);
      }
    }
    if (!pane || !text) continue;
    const history = notes.get(pane) ?? [];
    history.push({ time: new Date(entry.timestamp).toLocaleTimeString(), incoming: entry.type === "custom_message", text });
    notes.set(pane, history);
  }
  return { names, notes };
}

function agentRow(agent: MuxAgent, history: ReturnType<typeof peerHistory>) {
  const pane = agent.paneId!;
  const labels = agent.raw?.labels ?? {};
  const notes = history.notes.get(pane) ?? [];
  const name = preview(history.names.get(pane) || agent.name || pane);
  const decision = labels["p3.attention"] === "user" || labels["p3.waiting-on"] === "user";
  const blocked = agent.status === "blocked" || labels["p3.activity"] === "failed";
  const state = decision ? "Needs you" : blocked ? "Blocked" : labels["p3.activity"] || agent.status;
  const latest = notes.findLast(note => note.incoming && !/^(?:ok|thanks|got it|acknowledged|understood)[.! ]*$/i.test(note.text));
  const summary = preview(labels["p3.activity-summary"] || latest?.text || "No update yet");
  return { pane, name, state: preview(state), summary, notes, priority: decision ? 0 : blocked ? 1 : state === "done" ? 3 : 2 };
}

export async function showActivity(pi: ExtensionAPI, ctx: ExtensionContext) {
  const { id, backend } = selfIdentity();
  if (!id || !backend) return ctx.ui.notify("No connected peers", "info");
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
    let rows: ReturnType<typeof agentRow>[] = [];
    let selected = 0;
    let expanded = false;
    let offset = 0;
    let notice = "Loading agents…";
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let history = peerHistory(ctx);
    let leaf = ctx.sessionManager.getLeafId();
    const refresh = async () => {
      const agents = await connectedPeers(pi, id).catch(() => undefined);
      if (disposed) return;
      if (leaf !== ctx.sessionManager.getLeafId()) {
        history = peerHistory(ctx);
        leaf = ctx.sessionManager.getLeafId();
      }
      const pane = rows[selected]?.pane;
      rows = (agents ?? []).map(agent => agentRow(agent, history)).sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
      const index = rows.findIndex(row => row.pane === pane);
      if (index < 0) expanded = false;
      selected = Math.max(0, index);
      notice = agents ? "No connected agents" : "Peer status unavailable";
      tui.requestRender();
      timer = setTimeout(refresh, 5000);
      timer.unref();
    };
    void refresh();
    const height = () => Math.max(1, tui.terminal.rows - 5);
    return {
      invalidate() {},
      dispose() { disposed = true; clearTimeout(timer); },
      handleInput(key) {
        if (key === "q" || key === "\u0003" || (matchesKey(key, "escape") && !expanded)) return done();
        if (matchesKey(key, "escape") || matchesKey(key, "enter")) {
          expanded = !expanded && rows.length > 0;
          offset = 0;
        } else {
          const delta = matchesKey(key, "up") ? -1 : matchesKey(key, "down") ? 1 :
            matchesKey(key, "pageUp") ? -height() : matchesKey(key, "pageDown") ? height() : 0;
          if (!delta) return;
          if (expanded) offset = Math.max(0, offset - delta);
          else selected = Math.max(0, Math.min(rows.length - 1, selected + delta));
        }
        tui.requestRender();
      },
      render(width) {
        const size = height();
        const inner = Math.max(1, width - 4);
        const current = rows[selected];
        const lines = [theme.fg("accent", theme.bold(expanded ? current.name : `Team · ${rows.length} connected`)), ""];
        if (expanded) {
          const text = current.notes.flatMap(note => [theme.fg("dim", `${note.time}  ${note.incoming ? current.name : "Orchestrator"}`),
            ...wrapTextWithAnsi(clean(note.text), inner), ""]);
          if (!text.length) text.push("No messages exchanged in this session.");
          offset = Math.min(offset, Math.max(0, text.length - size));
          lines.push(...text.slice(Math.max(0, text.length - offset - size), text.length - offset));
        } else if (!rows.length) lines.push(notice);
        else {
          const nameWidth = Math.min(46, Math.floor(inner * 0.34));
          const columns = (state: string, name: string, summary: string) => `${pad(state, 12)}  ${pad(name, nameWidth)}  ${summary}`;
          lines.push(theme.fg("dim", `  ${columns("Status", "Agent", "Latest update")}`));
          const start = Math.max(0, Math.min(rows.length - size, selected - Math.floor(size / 2)));
          for (const row of rows.slice(start, start + size)) {
            const state = theme.fg(row.priority < 2 ? "warning" : row.priority === 3 ? "dim" : "success", row.state);
            const name = row === current ? theme.fg("accent", row.name) : row.name;
            lines.push(`${row === current ? "›" : " "} ${columns(state, name, row.summary)}`);
          }
        }
        while (lines.length < size + 4) lines.push("");
        lines.push(theme.fg("muted", expanded ? "↑ ↓ scroll   ·   Esc back" : "↑ ↓ select   ·   Enter messages   ·   Esc close"));
        return lines.slice(0, tui.terminal.rows).map(line => pad(`  ${line}`, width));
      },
    };
  }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } });
}
