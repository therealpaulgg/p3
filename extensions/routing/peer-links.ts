import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { MuxAgent } from "./mux.ts";

/** A Pi session (hashed ID) in a terminal. Ends of other machines, and links written by older versions, name no session. */
export interface PeerIdentity { pane: string; terminal: string; session?: string }
/** `owner`: the parent's session ID, which the `p3.owner` label shows. */
interface ChildLink { child: PeerIdentity; parent: PeerIdentity; owner?: string }
interface SiblingLink { kind?: "sibling"; children: [PeerIdentity, PeerIdentity]; parent: PeerIdentity; task: string }
/** `primary`: the end on another machine that launched the other one. */
interface UserLink { kind: "user-directed"; primary?: string; children: [PeerIdentity, PeerIdentity]; task: string }
type Edge = SiblingLink | UserLink;

// Not getAgentDir(): the relay for other machines runs without Pi's packages.
const root = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "state", "peer-links");
const KEEP_MS = 90 * 24 * 60 * 60_000;
// Links used to live in the temporary folder, which a reboot clears.
const temporary = join(tmpdir(), `pi-peer-links-${process.getuid?.() ?? "local"}`);
if (!existsSync(root) && existsSync(temporary)) {
  const copy = `${root}.${process.pid}.${randomUUID()}`;
  try {
    mkdirSync(join(root, ".."), { recursive: true, mode: 0o700 });
    cpSync(temporary, copy, { recursive: true, preserveTimestamps: true, filter: (path) => path === temporary || path.endsWith(".json") });
    renameSync(copy, root);
  } catch { rmSync(copy, { recursive: true, force: true }); /* another session was first, or the next one retries */ }
}
const key = (pane: string) => createHash("sha256").update(pane).digest("hex");
const childPath = (pane: string) => join(root, `child-${key(pane)}.json`);
const edgePath = (a: string, b: string) => join(root, `edge-${[key(a), key(b)].sort().join("-")}.json`);
const same = (a: PeerIdentity, b: PeerIdentity) => a.pane === b.pane && a.terminal === b.terminal &&
  (!a.session || !b.session || a.session === b.session);
const read = <T>(path: string): T | undefined => {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; }
};
const write = (path: string, value: unknown) => {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
};
const edgeBetween = (a: PeerIdentity, b: PeerIdentity): Edge | undefined => {
  const edge = read<Edge>(edgePath(a.pane, b.pane));
  return edge?.children?.some((child) => same(child, a)) && edge.children.some((child) => same(child, b)) ? edge : undefined;
};

export function recordChild(parent: PeerIdentity, child: PeerIdentity, owner?: string): void {
  write(childPath(child.pane), { parent, child, owner } satisfies ChildLink);
}

export function ownerOf(child: PeerIdentity): string | undefined {
  const link = read<ChildLink>(childPath(child.pane));
  return link && same(link.child, child) ? link.owner : undefined;
}

export function childOf(parent: PeerIdentity, child: PeerIdentity): boolean {
  const link = read<ChildLink>(childPath(child.pane));
  if (link && same(link.parent, parent) && same(link.child, child)) return true;
  const edge = edgeBetween(parent, child);
  return edge?.kind === "user-directed" && edge.primary === parent.pane;
}

export function connectSiblings(parent: PeerIdentity, first: PeerIdentity, second: PeerIdentity, task: string): void {
  if (first.pane === second.pane || !childOf(parent, first) || !childOf(parent, second)) {
    throw new Error("Both peers must be live children launched by this primary");
  }
  if (edgeBetween(first, second)?.kind === "user-directed") throw new Error("This connection is user-directed; an endpoint must disconnect it first");
  write(edgePath(first.pane, second.pane), { kind: "sibling", parent, children: [first, second], task } satisfies SiblingLink);
}

export function disconnectSiblings(parent: PeerIdentity, first: PeerIdentity, second: PeerIdentity): void {
  if (!childOf(parent, first) || !childOf(parent, second)) throw new Error("Both peers must be live children launched by this primary");
  const edge = edgeBetween(first, second);
  if (edge?.kind === "user-directed") throw new Error("This connection is user-directed; an endpoint must disconnect it first");
  if (edge) rmSync(edgePath(first.pane, second.pane), { force: true });
}

export function connectUserDirected(caller: PeerIdentity, other: PeerIdentity, task: string, primary?: string): void {
  if (caller.pane === other.pane) throw new Error("Cannot connect an agent to itself");
  const existing = edgeBetween(caller, other);
  if (existing && existing.kind !== "user-directed") throw new Error("This connection is managed by the common launching primary");
  write(edgePath(caller.pane, other.pane), { kind: "user-directed", children: [caller, other], task, primary } satisfies UserLink);
}

export function disconnectUserDirected(caller: PeerIdentity, other: PeerIdentity): void {
  if (edgeBetween(caller, other)?.kind !== "user-directed") throw new Error("No live user-directed connection for these agents");
  rmSync(edgePath(caller.pane, other.pane));
}

export function canMessage(sender: PeerIdentity, recipient: PeerIdentity): boolean {
  if (childOf(sender, recipient) || childOf(recipient, sender)) return true;
  const edge = edgeBetween(sender, recipient);
  if (!edge || typeof edge.task !== "string" || !edge.task.trim()) return false;
  if (edge.kind === "user-directed") return true;
  return (edge.kind === undefined || edge.kind === "sibling") &&
    childOf(edge.parent, sender) && childOf(edge.parent, recipient);
}

const sessionPath = (sessionId: string) => join(root, `session-${key(sessionId)}.json`);

/** Several reopened sessions move their links at once, and one link can name two of them. */
function withLinksLock(operation: () => void): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = join(root, "move.lock");
  for (let attempt = 0; ; attempt++) {
    try { mkdirSync(lock, { mode: 0o700 }); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 200) throw error;
      const held = statSync(lock, { throwIfNoEntry: false });
      if (held && Date.now() - held.mtimeMs > 2000) try { rmdirSync(lock); } catch { /* another session cleared it */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try { operation(); } finally { try { rmdirSync(lock); } catch { /* cleared as stale */ } }
}

function rewriteLinks(change: (party: PeerIdentity) => PeerIdentity): void {
  for (const file of readdirSync(root).filter((name) => /^(child|edge)-.*\.json$/.test(name))) {
    const path = join(root, file);
    const link = read<ChildLink & Partial<SiblingLink>>(path);
    const parties = link ? [link.child, link.parent, ...(link.children ?? [])].filter(Boolean) : [];
    // A connection to another machine ends with its process instead of moving. Having launched an agent there does not.
    if (!link || link.children?.some((party) => party.pane.includes("/")) || parties.every((party) => change(party) === party)) continue;
    const changed = { ...link, ...(link.parent && { parent: change(link.parent) }), ...(link.child && { child: change(link.child) }),
      ...(link.children && { children: link.children.map(change) }) };
    const target = changed.children ? edgePath(changed.children[0].pane, changed.children[1].pane) : childPath(changed.child.pane);
    write(target, changed);
    if (target !== path) rmSync(path, { force: true });
  }
}

/** Links that name no session belong to the last session recorded in their terminal. */
function nameSessions(at: PeerIdentity, fallback: string): void {
  const [latest] = readdirSync(root).filter((name) => /^session-.*\.json$/.test(name)).filter((name) => {
    const recorded = read<PeerIdentity>(join(root, name));
    return recorded && same(recorded, at);
  }).sort((a, b) => statSync(join(root, b)).mtimeMs - statSync(join(root, a)).mtimeMs);
  const session = latest ? latest.slice("session-".length, -".json".length) : key(fallback);
  rewriteLinks((party) => !party.session && same(party, at) ? { ...party, session } : party);
}

/**
 * Remembers where each session runs and moves its links along when it is reopened in a new terminal.
 * `runsIn` says whether the session is still open in the old one. `replaced` is the session it took over from in this terminal.
 */
export async function followSession(sessionId: string, { pane, terminal }: PeerIdentity, runsIn: (previous: PeerIdentity) => Promise<boolean>, replaced = sessionId): Promise<void> {
  const self = { pane, terminal };
  withLinksLock(() => nameSessions(self, replaced));
  const recorded = () => read<PeerIdentity>(sessionPath(sessionId));
  const previous = recorded();
  const moved = !!previous && !same(previous, self);
  if (moved && await runsIn(previous)) return;
  withLinksLock(() => {
    const current = recorded();
    if (current?.pane !== previous?.pane || current?.terminal !== previous?.terminal) return; // reopened elsewhere meanwhile
    if (moved) {
      nameSessions(previous, sessionId);
      const session = key(sessionId);
      rewriteLinks((party) => party.session === session && same(party, previous) ? { ...self, session } : party);
    }
    write(sessionPath(sessionId), self);
    dropOldLinks(self);
  });
}

/** Forgets what no session has used for a long time. Starting a session counts as using its links. */
function dropOldLinks(self: PeerIdentity): void {
  for (const file of readdirSync(root).filter((name) => name.endsWith(".json"))) {
    const path = join(root, file);
    const link = read<ChildLink & Partial<SiblingLink>>(path);
    if ([link?.child, link?.parent, ...(link?.children ?? [])].some((party) => party && same(party, self))) utimesSync(path, new Date(), new Date());
    else if (Date.now() - statSync(path).mtimeMs > KEEP_MS) rmSync(path, { force: true });
  }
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

/** Ends the connections other machines hold to this terminal; their relays stop once the link is gone. */
export function dropFarLinks(pane: string): void {
  for (const { paneId } of linkedFarAgents({ pane, terminal: pane })) rmSync(edgePath(pane, paneId!), { force: true });
}

export const peerIdentity = (agent: MuxAgent | undefined, pane: string, sessionId = agent?.reportedSessionId): PeerIdentity => {
  if (agent?.paneId !== pane || agent?.kind !== "pi" || typeof agent?.terminalId !== "string" || !agent.terminalId) {
    throw new Error(`No live Pi agent identity for pane ${pane}`);
  }
  return { pane, terminal: agent.terminalId, ...(sessionId && { session: key(sessionId) }) };
};
