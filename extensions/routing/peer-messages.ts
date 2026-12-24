import { createHash } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface PeerMessage { id: string; senderPane: string; text: string; supersedes?: string; evidence?: string }
export type PeerMessageState = "queued" | "delivered" | "acknowledged" | "superseded";
export type PeerRequest = { type: "message"; message: PeerMessage } | { type: "status"; id: string; senderPane: string };
const LIMIT = 1024 * 1024;

export function formatPeerInbox(
  entries: readonly { message: PeerMessage; state: PeerMessageState }[],
  { message, before }: { message?: number; before?: number },
): string {
  if (message !== undefined) {
    const receipt = entries[message - 1];
    if (!receipt) return "No such inbox message.";
    const { senderPane, id, text } = receipt.message;
    return `#${message} [${receipt.state}] from ${senderPane.slice(0, 80)} · ${id.slice(0, 128)}\n${text}`;
  }
  if (!entries.length) return "No peer messages received since this Pi process started.";
  const end = Math.min(entries.length, before === undefined ? entries.length : before - 1);
  if (!end) return "No older peer messages.";
  const start = Math.max(0, end - 10);
  const lines = [`${entries.length} total · open with message=<number>${start ? ` · older: before=${start + 1}` : ""}`];
  for (let i = end - 1; i >= start; i--) {
    const { state, message: item } = entries[i];
    const text = item.text.replace(/\s+/g, " ").trim();
    const preview = text.length > 160 ? `${text.slice(0, 159)}…` : text;
    lines.push(`#${i + 1} [${state}] ${item.senderPane.slice(0, 80)}: ${preview}`);
  }
  return lines.join("\n");
}

export const peerInboxPath = (paneId: string) => join(tmpdir(), `pi-peer-${process.getuid?.() ?? "local"}-${createHash("sha256").update(paneId).digest("hex").slice(0, 20)}.sock`);

/** Where `from` sends messages for `to`; an agent on another machine (`machine/t7`) is reached through that pair's bridge. */
export const outboxPath = (from: string, to: string) => peerInboxPath(to.includes("/") ? `${from}>${to}` : to);

export async function startPeerInbox(
  path: string,
  receive: (message: PeerMessage) => Promise<void>,
  status: (id: string, senderPane: string) => PeerMessageState | undefined | Promise<PeerMessageState | undefined>,
): Promise<Server> {
  rmSync(path, { force: true });
  const server = createServer((socket) => {
    let input = "";
    socket.on("error", () => {}); // a sender that gave up must not end this Pi session
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      input += chunk;
      if (Buffer.byteLength(input) > LIMIT) { socket.end("error: message too long\n"); return; }
      const end = input.indexOf("\n");
      if (end < 0) return;
      socket.removeAllListeners("data");
      try {
        const request = JSON.parse(input.slice(0, end)) as PeerRequest;
        if (request.type === "status") {
          void Promise.resolve(status(request.id, request.senderPane)).then((state) => socket.end(`${JSON.stringify({ state: state ?? "unknown" })}\n`), (error) => socket.end(`error: ${String(error)}\n`));
        } else if (request.type === "message") {
          void receive(request.message).then(() => socket.end("ok\n"), (error) => socket.end(`error: ${String(error)}\n`));
        } else socket.end("error: invalid request\n");
      } catch { socket.end("error: invalid request\n"); }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  chmodSync(path, 0o600);
  return server;
}

/** Whether a live Pi listens there; a crashed one leaves its socket file behind. */
export const peerInboxAnswers = (path: string) => new Promise<boolean>((resolve) => {
  const socket = createConnection(path);
  socket.once("connect", () => { socket.end(); resolve(true); });
  socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code !== "ENOENT" && error.code !== "ECONNREFUSED"));
});

function requestPeer(path: string, request: PeerRequest): Promise<string> {
  const payload = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(payload) > LIMIT) return Promise.reject(new Error("Peer evidence payload exceeds its transport limit"));
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const timer = setTimeout(() => socket.destroy(new Error("Peer message timed out")), 10000);
    let reply = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(payload));
    socket.on("data", (chunk: string) => { reply += chunk; });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    socket.once("close", () => {
      clearTimeout(timer);
      const text = reply.trim();
      if (text.startsWith("error:") || !text) reject(new Error(text || "Peer inbox did not respond"));
      else resolve(text);
    });
  });
}

export async function sendPeerMessage(path: string, message: PeerMessage): Promise<void> {
  const reply = await requestPeer(path, { type: "message", message });
  if (reply !== "ok") throw new Error(`Unexpected peer inbox reply: ${reply}`);
}

export async function peerMessageStatus(path: string, id: string, senderPane: string): Promise<PeerMessageState | "unknown"> {
  const reply = JSON.parse(await requestPeer(path, { type: "status", id, senderPane })) as { state: PeerMessageState | "unknown" };
  return reply.state;
}
