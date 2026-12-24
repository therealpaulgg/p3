import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MuxAgent } from "./mux.ts";

// Herdr's terminal ID identifies the live terminal behind a pane without tying links to a Pi session restart.
export interface PeerIdentity { pane: string; terminal: string }
interface ChildLink { child: PeerIdentity; parent: PeerIdentity }
interface SiblingLink { kind?: "sibling"; children: [PeerIdentity, PeerIdentity]; parent: PeerIdentity; task: string }
interface UserLink { kind: "user-directed"; children: [PeerIdentity, PeerIdentity]; task: string }
type Edge = SiblingLink | UserLink;

const root = join(tmpdir(), `pi-peer-links-${process.getuid?.() ?? "local"}`);
const key = (pane: string) => createHash("sha256").update(pane).digest("hex");
const childPath = (pane: string) => join(root, `child-${key(pane)}.json`);
const edgePath = (a: string, b: string) => join(root, `edge-${[key(a), key(b)].sort().join("-")}.json`);
const same = (a: PeerIdentity, b: PeerIdentity) => a.pane === b.pane && a.terminal === b.terminal;
const read = <T>(path: string): T | undefined => {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; }
};
const write = (path: string, value: unknown) => {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, path);
};

export function recordChild(parent: PeerIdentity, child: PeerIdentity): void {
  write(childPath(child.pane), { parent, child } satisfies ChildLink);
}

export function childOf(parent: PeerIdentity, child: PeerIdentity): boolean {
  const link = read<ChildLink>(childPath(child.pane));
  return !!link && same(link.parent, parent) && same(link.child, child);
}

export function connectSiblings(parent: PeerIdentity, first: PeerIdentity, second: PeerIdentity, task: string): void {
  if (first.pane === second.pane || !childOf(parent, first) || !childOf(parent, second)) {
    throw new Error("Both peers must be live children launched by this primary");
  }
  const path = edgePath(first.pane, second.pane);
  if (read<Edge>(path)?.kind === "user-directed") throw new Error("This connection is user-directed; an endpoint must disconnect it first");
  write(path, { kind: "sibling", parent, children: [first, second], task } satisfies SiblingLink);
}

export function disconnectSiblings(parent: PeerIdentity, first: PeerIdentity, second: PeerIdentity): void {
  if (!childOf(parent, first) || !childOf(parent, second)) throw new Error("Both peers must be live children launched by this primary");
  const path = edgePath(first.pane, second.pane);
  if (read<Edge>(path)?.kind === "user-directed") throw new Error("This connection is user-directed; an endpoint must disconnect it first");
  rmSync(path, { force: true });
}

export function connectUserDirected(caller: PeerIdentity, other: PeerIdentity, task: string): void {
  if (caller.pane === other.pane) throw new Error("Cannot connect an agent to itself");
  const path = edgePath(caller.pane, other.pane);
  const existing = read<Edge>(path);
  if (existing && existing.kind !== "user-directed") throw new Error("This connection is managed by the common launching primary");
  write(path, { kind: "user-directed", children: [caller, other], task } satisfies UserLink);
}

export function disconnectUserDirected(caller: PeerIdentity, other: PeerIdentity): void {
  const path = edgePath(caller.pane, other.pane);
  const edge = read<Edge>(path);
  if (edge?.kind !== "user-directed" || !edge.children.some((child) => same(child, caller)) ||
    !edge.children.some((child) => same(child, other))) throw new Error("No live user-directed connection for these agents");
  rmSync(path);
}

export function canMessage(sender: PeerIdentity, recipient: PeerIdentity): boolean {
  if (childOf(sender, recipient) || childOf(recipient, sender)) return true;
  const edge = read<Edge>(edgePath(sender.pane, recipient.pane));
  if (!edge || typeof edge.task !== "string" || !edge.task.trim() ||
    !edge.children?.some((child) => same(child, sender)) || !edge.children.some((child) => same(child, recipient))) return false;
  if (edge.kind === "user-directed") return true;
  return (edge.kind === undefined || edge.kind === "sibling") &&
    childOf(edge.parent, sender) && childOf(edge.parent, recipient);
}

const sessionPath = (sessionId: string) => join(root, `session-${key(sessionId)}.json`);

/** Several reopened sessions move their links at once, and one link can name two of them. */
function withLinksLock(operation: () => void): void {
  const lock = join(root, "move.lock");
  for (let attempt = 0; ; attempt++) {
    try { mkdirSync(lock, { mode: 0o700 }); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 100) throw error;
      const held = statSync(lock, { throwIfNoEntry: false });
      if (held && Date.now() - held.mtimeMs > 10_000) try { rmdirSync(lock); } catch { /* another session cleared it */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try { operation(); } finally { rmdirSync(lock); }
}

function moveLinks(from: PeerIdentity, to: PeerIdentity): void {
  const move = (identity: PeerIdentity) => same(identity, from) ? to : identity;
  for (const file of readdirSync(root).filter((name) => /^(child|edge)-.*\.json$/.test(name))) {
    const path = join(root, file);
    const link = read<ChildLink & Partial<SiblingLink>>(path);
    const parties = link ? [link.child, link.parent, ...(link.children ?? [])].filter(Boolean) : [];
    // A connection to another machine ended with the old process.
    if (!link || !parties.some((party) => same(party, from)) || parties.some((party) => party.pane.includes("/"))) continue;
    const moved = { ...link, ...(link.parent && { parent: move(link.parent) }), ...(link.child && { child: move(link.child) }),
      ...(link.children && { children: link.children.map(move) }) };
    const target = moved.children ? edgePath(moved.children[0].pane, moved.children[1].pane) : childPath(moved.child.pane);
    write(target, moved);
    if (target !== path) rmSync(path, { force: true });
  }
}

/**
 * Links name terminals, and a session reopened after a crash gets a new one. Remembers where each session
 * runs and moves its links along. `check` says what is in the old terminal now. Returns the old terminal if links moved.
 */
export async function followSession(sessionId: string, self: PeerIdentity, check: (previous: PeerIdentity) => Promise<"gone" | "same session" | "other">): Promise<PeerIdentity | undefined> {
  const previous = read<PeerIdentity>(sessionPath(sessionId));
  const found = previous && !same(previous, self) ? await check(previous) : undefined;
  if (found === "same session") return undefined;
  if (found === "gone") withLinksLock(() => moveLinks(previous!, self));
  write(sessionPath(sessionId), self);
  return found === "gone" ? previous : undefined;
}

/** Our core cannot look up an agent that connected to us from another machine (`user@host/t7`); the link vouches for it. */
const FAR_PANE = /^[^/]+@[^/]+\//;
const farAgent = (pane: string): MuxAgent => ({ id: pane, paneId: pane, terminalId: pane, kind: "pi", status: "remote", raw: undefined });

export function linkedFarAgent(self: PeerIdentity, pane: string): MuxAgent | undefined {
  return FAR_PANE.test(pane) && canMessage(self, { pane, terminal: pane }) ? farAgent(pane) : undefined;
}

export function linkedFarAgents(self: PeerIdentity): MuxAgent[] {
  let files: string[];
  try { files = readdirSync(root); } catch { return []; }
  return files.filter((file) => file.startsWith("edge-") && file.includes(key(self.pane))).flatMap((file) => {
    const other = read<Edge>(join(root, file))?.children?.find((child) => child.pane !== self.pane);
    return (other && linkedFarAgent(self, other.pane)) ?? [];
  });
}

export const peerIdentity = (agent: MuxAgent | undefined, pane: string): PeerIdentity => {
  if (agent?.paneId !== pane || agent?.kind !== "pi" || typeof agent?.terminalId !== "string" || !agent.terminalId) {
    throw new Error(`No live Pi agent identity for pane ${pane}`);
  }
  return { pane, terminal: agent.terminalId };
};
