import { randomUUID } from "node:crypto";
import { rmSync, statSync } from "node:fs";
import type { Readable } from "node:stream";
import { connectUserDirected, disconnectUserDirected } from "./peer-links.ts";
import { outboxPath, peerInboxPath, peerMessageStatus, sendPeerMessage, startPeerInbox, type PeerMessage, type PeerMessageState } from "./peer-messages.ts";

// Peer messages between two accounts or machines. Each end runs a bridge: a local socket standing in
// for the far agent, joined to the other bridge by the stdio of one ssh process the connecting side starts.

type BridgeRequest = { type: "message"; message: Omit<PeerMessage, "senderPane"> } | { type: "status"; id: string };
type Frame = { id: string; request?: BridgeRequest; reply?: PeerMessageState | "unknown" | "ok"; error?: string };
/** `primary`: the remote agent launched the local one. */
export interface BridgeEnds { local: string; remote: string; task: string; primary?: boolean }
export interface PeerBridge { receive: (line: string) => void; replaced: () => boolean; close: () => void }

export const RELAY_READY = "p3-peer-relay ready";
const LINE_LIMIT = 1024 * 1024;
const REPLY_TIMEOUT = 10_000;
const MESSAGE_ID = /^[\w-]{1,64}$/;
const STATES: unknown[] = ["queued", "delivered", "acknowledged", "superseded"] satisfies PeerMessageState[];
/** Text from the far side that ends up in a tool result: one short, visibly quoted line. */
export const quoteFar = (text: unknown) => JSON.stringify(String(text).slice(0, 300));
const identity = (pane: string) => ({ pane, terminal: pane });

export function onLines(input: Readable, line: (text: string) => void, overflow: () => void): void {
  let buffered = "";
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    const lines = (buffered + chunk).split("\n");
    buffered = lines.pop()!;
    if (buffered.length > LINE_LIMIT) { buffered = ""; overflow(); return; }
    for (const text of lines) line(text);
  });
}

export async function startPeerBridge({ local, remote, task, primary }: BridgeEnds, write: (line: string) => void): Promise<PeerBridge> {
  const waiting = new Map<string, (frame: Frame) => void>();
  const ask = (request: BridgeRequest) => new Promise<Frame["reply"]>((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => waiting.get(id)?.({ id, error: "Peer connection timed out" }), REPLY_TIMEOUT);
    waiting.set(id, (frame) => {
      clearTimeout(timer);
      waiting.delete(id);
      if (frame.error) reject(new Error(frame.error)); else resolve(frame.reply);
    });
    write(JSON.stringify({ id, request } satisfies Frame));
  });

  // The sender is always this connection's far agent, never a name taken from the request.
  const answer = async (request: BridgeRequest): Promise<Frame["reply"]> => {
    if (replaced()) throw new Error("This connection was replaced by a newer one");
    if (request.type === "status") return peerMessageStatus(peerInboxPath(local), request.id, remote);
    if (request.type !== "message") throw new Error("Invalid peer request");
    const { id, text, supersedes, evidence } = request.message;
    // Ids are shown in the recipient's sender header, which the far side must not be able to rewrite.
    if (![id, supersedes ?? id].every((value) => typeof value === "string" && MESSAGE_ID.test(value))) throw new Error("Invalid peer message id");
    await sendPeerMessage(peerInboxPath(local), { id, text, supersedes, evidence, senderPane: remote });
    return "ok";
  };

  const path = outboxPath(local, remote);
  const server = await startPeerInbox(path, async ({ senderPane, ...message }) => {
    if (senderPane !== local) throw new Error("This connection belongs to another agent");
    await ask({ type: "message", message });
  }, async (id, senderPane) => {
    const state = senderPane === local ? await ask({ type: "status", id }) : undefined;
    return STATES.includes(state) ? state as PeerMessageState : undefined;
  });
  const inode = statSync(path).ino;
  try { connectUserDirected(identity(local), identity(remote), task, primary ? remote : undefined); }
  catch (error) { server.close(); throw error; }
  // After a lost network, a newer connection for this pair can replace the socket and link before this end notices.
  const replaced = () => statSync(path, { throwIfNoEntry: false })?.ino !== inode;

  let closed = false;
  return {
    replaced,
    receive(line) {
      let frame: Frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (typeof frame?.id !== "string") return;
      if (!frame.request) {
        waiting.get(frame.id)?.({ ...frame, error: frame.error && `the other machine reported ${quoteFar(frame.error)}` });
        return;
      }
      answer(frame.request).then(
        (reply) => write(JSON.stringify({ id: frame.id, reply } satisfies Frame)),
        (error) => write(JSON.stringify({ id: frame.id, error: error instanceof Error ? error.message : String(error) } satisfies Frame)),
      );
    },
    close() {
      if (closed) return;
      closed = true;
      for (const settle of [...waiting.values()]) settle({ id: "", error: "Peer connection closed" });
      if (replaced()) { server.unref(); return; } // closing the server would unlink the newer socket
      server.close();
      rmSync(path, { force: true });
      try { disconnectUserDirected(identity(local), identity(remote)); } catch { /* the agent already disconnected */ }
    },
  };
}
