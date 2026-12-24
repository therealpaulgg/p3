import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { redactSensitiveText, serializeMessage } from "../advisor/context.ts";

export async function showActivity(ctx: ExtensionContext) {
  const entries = ctx.sessionManager.getBranch().filter(entry =>
    entry.type === "custom_message" || (entry.type === "message" &&
      (entry.message.role === "toolResult" || entry.message.role === "assistant" || entry.message.role === "user")));
  if (!entries.length) return ctx.ui.notify("No activity yet", "info");
  let index = entries.length - 1;
  let offset = 0;
  await ctx.ui.custom<void>((tui, theme, _keys, done) => ({
    invalidate() {},
    handleInput(key) {
      if (matchesKey(key, "escape") || key === "q" || key === "\u0003") return done();
      if (matchesKey(key, "left") || matchesKey(key, "right")) {
        index = Math.max(0, Math.min(entries.length - 1, index + (matchesKey(key, "left") ? -1 : 1)));
        offset = 0;
      }
      if (matchesKey(key, "up")) offset--;
      if (matchesKey(key, "down")) offset++;
      if (matchesKey(key, "pageUp")) offset -= Math.max(1, tui.terminal.rows - 6);
      if (matchesKey(key, "pageDown")) offset += Math.max(1, tui.terminal.rows - 6);
      tui.requestRender();
    },
    render(width) {
      const entry = entries[index];
      let body = "";
      if (entry.type === "custom_message") {
        const content = typeof entry.content === "string" ? entry.content : entry.content.map(c => c.type === "text" ? c.text : "[image]").join("\n");
        body = `${entry.customType}\n${content}`;
      } else if (entry.type === "message") {
        const msg = entry.message;
        if (msg.role === "assistant" || msg.role === "toolResult" || msg.role === "user") body = serializeMessage(msg);
      }
      const lines = wrapTextWithAnsi(redactSensitiveText(stripVTControlCharacters(body)), width);
      const height = Math.max(1, tui.terminal.rows - 6);
      offset = Math.max(0, Math.min(offset, lines.length - height));
      return [theme.fg("accent", truncateToWidth(`Activity ${index + 1}/${entries.length} · ${new Date(entry.timestamp).toLocaleTimeString()}`, width)),
        ...lines.slice(offset, offset + height), theme.fg("dim", truncateToWidth("← → entries · ↑ ↓ scroll · Esc close", width))];
    },
  }), { overlay: true, overlayOptions: { width: "95%" } });
}
