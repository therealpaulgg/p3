import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { redactSensitiveText } from "../advisor/context.ts";

type Row = { time: string; label: string; summary: string; detail: () => string; failed?: boolean };
const clean = (text: string) => redactSensitiveText(stripVTControlCharacters(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " "));
const preview = (text: string) => clean(text.slice(0, 500)).replace(/\s+/g, " ").trim();
const labels: Record<string, string> = {
  "github-pr-update": "GitHub", "github-pr-milestone": "GitHub", "bash-job-complete": "Job finished",
  "subagent-completion": "Completed", "subagent-question": "Decision", "subagent-notification": "Agent", "subagent-message": "Agent",
};

function feed() {
  const rows: Row[] = [];
  const calls = new Map<string, Row>();
  const names = new Map<string, string>();
  function add(entry: SessionEntry) {
    const time = entry.timestamp.slice(11, 19);
    const line = (label: string, text: string) => rows.push({ time, label: preview(label), summary: preview(text), detail: () => text });
    if (entry.type === "custom_message") {
      if (typeof entry.content !== "string") return;
      if (entry.customType === "peer agent message") {
        const pane = (entry.details as { senderPane?: string })?.senderPane ?? "";
        const [header, ...parts] = entry.content.split("\n\n");
        const sender = names.get(pane) ?? header.split(" · ")[0].replace(/^From /, "");
        if (parts.at(-1)?.startsWith("Reply to ")) parts.pop();
        line(`← ${sender}`, parts.join("\n\n"));
      } else if (labels[entry.customType]) line(labels[entry.customType], entry.content);
      return;
    }
    if (entry.type !== "message") return;
    const msg = entry.message;
    if (msg.role === "toolResult") {
      const row = calls.get(msg.toolCallId);
      if (!row) return;
      calls.delete(msg.toolCallId);
      if (msg.toolName === "workspace_agent" && !msg.isError) {
        const info = msg.details as { paneId?: string; agent?: string; work?: { description: string } };
        if (info?.work?.description && info.paneId) {
          names.set(info.paneId, info.work.description);
          if (info.agent) names.set(info.agent, info.work.description);
        }
      }
      row.failed = msg.isError;
      const input = row.detail;
      row.detail = () => `${input()}\n\n${msg.isError ? "Failed" : "Result"}\n${msg.content.map(c => c.type === "text" ? c.text : "[image]").join("\n")}`;
      return;
    }
    if (msg.role === "user") {
      line("You", typeof msg.content === "string" ? msg.content : msg.content.map(c => c.type === "text" ? c.text : "[image]").join("\n"));
    }
    if (msg.role !== "assistant") return;
    for (const part of msg.content) {
      if (part.type === "text" && part.text.trim()) line("Orchestrator", part.text);
      if (part.type !== "toolCall") continue;
      const a = part.arguments;
      let label = part.name.replaceAll("_", " ");
      let summary = String(a.description ?? a.path ?? a.action ?? a.query ?? "");
      if (part.name === "message_agent") {
        label = `→ ${names.get(String(a.target)) ?? a.target}`;
        summary = String(a.text);
      } else if (part.name === "workspace_agent" || part.name === "subagent") {
        label = "Assignment";
      } else if (part.name === "publish_update") {
        if (!a.text) continue;
        label = "Update";
        summary = String(a.text);
      } else if (part.name === "bash") {
        label = "Command";
        summary = String(a.command).split("\n")[0];
      }
      const row = { time, label: preview(label), summary: preview(summary), detail: () => JSON.stringify(a, null, 2) };
      rows.push(row);
      calls.set(part.id, row);
    }
  }
  return { rows, add };
}

export async function showActivity(ctx: ExtensionContext) {
  const session = ctx.sessionManager;
  const { rows, add } = feed();
  let leaf = session.getLeafId();
  for (const entry of session.getBranch()) add(entry);
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
    let follow = true;
    let selected = 0;
    let expanded = false;
    let offset = 0;
    const timer = setInterval(() => {
      const next = session.getLeafId();
      if (next === leaf) return;
      const pending: SessionEntry[] = [];
      let id = next;
      while (id && id !== leaf) {
        const entry = session.getEntry(id);
        if (!entry) break;
        pending.push(entry);
        id = entry.parentId;
      }
      if (id !== leaf) return done();
      pending.reverse().forEach(add);
      leaf = next;
      tui.requestRender();
    }, 500);
    timer.unref();
    const height = () => Math.max(1, tui.terminal.rows - 3);
    return {
      invalidate() {},
      dispose() { clearInterval(timer); },
      handleInput(key) {
        if (key === "q" || key === "\u0003" || (matchesKey(key, "escape") && !expanded)) return done();
        if (matchesKey(key, "escape") || matchesKey(key, "enter")) {
          expanded = !expanded && rows.length > 0;
          follow = false;
          offset = 0;
        } else if (key === "f" || matchesKey(key, "end")) {
          follow = true;
          expanded = false;
        } else {
          const delta = matchesKey(key, "up") ? -1 : matchesKey(key, "down") ? 1 :
            matchesKey(key, "pageUp") ? -height() : matchesKey(key, "pageDown") ? height() : 0;
          if (!delta) return;
          if (expanded) offset += delta;
          else {
            selected = Math.max(0, Math.min(rows.length - 1, selected + delta));
            follow = false;
          }
        }
        tui.requestRender();
      },
      render(width) {
        const size = height();
        const inner = Math.max(1, width - 4);
        if (follow) selected = Math.max(0, rows.length - 1);
        const current = rows[selected];
        const lines = [theme.fg("accent", theme.bold(`Activity   ·   ${follow ? "LIVE" : "Paused"}   ·   UTC`)), ""];
        if (expanded && current) {
          const text = wrapTextWithAnsi(clean(current.detail()), inner);
          offset = Math.max(0, Math.min(offset, text.length - size + 1));
          lines.push(theme.fg("accent", `${current.time}  ${current.label}`), ...text.slice(offset, offset + size - 1));
        } else {
          const start = Math.max(0, Math.min(rows.length - size, selected - Math.floor(size / 2)));
          for (const row of rows.slice(start, start + size)) {
            const label = theme.fg(row.failed ? "error" : "accent", truncateToWidth(row.label, Math.max(8, Math.floor(inner / 3))));
            lines.push(`${row === current ? "›" : " "} ${theme.fg("dim", row.time)}  ${label}  ${row.failed ? "Failed · " : ""}${row.summary}`);
          }
          if (!rows.length) lines.push("Waiting for activity…");
        }
        while (lines.length < size + 2) lines.push("");
        lines.push(theme.fg("muted", expanded ? "↑ ↓ scroll   ·   Esc back   ·   q close" : "↑ ↓ move   ·   Enter details   ·   f follow   ·   Esc close"));
        return lines.slice(0, tui.terminal.rows).map(line => {
          const clipped = truncateToWidth(`  ${line}`, width);
          return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
        });
      },
    };
  }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } });
}
