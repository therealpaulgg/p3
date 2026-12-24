import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canMessage, childOf, connectSiblings, followSession, keepLinks, peerIdentity, recordChild } from "./peer-links.ts";

const terminal = () => { const pane = `t${randomUUID()}`; return { pane, terminal: pane }; };
const as = (sessionId: string, { pane }: { pane: string }) => peerIdentity({ id: pane, paneId: pane, terminalId: pane, kind: "pi", status: "idle", raw: {} }, pane, sessionId);
const closed = async () => false;

// Sessions that run p3 from before links named sessions wrote the first kind and must keep working.
for (const named of [false, true]) {
  test(`a coordinator and its agents keep exactly their connections when reopened in new terminals (links ${named ? "name" : "do not name"} sessions)`, async () => {
    const agents = [terminal(), terminal(), terminal()].map((pane) => ({ id: randomUUID(), pane, reopened: terminal() }));
    const [parent, first, second] = agents.map(({ id, pane }) => named ? as(id, pane) : pane);
    recordChild(parent, first);
    recordChild(parent, second);
    connectSiblings(parent, first, second, "test");
    for (const { id, pane } of agents) await followSession(id, pane, closed);
    for (const { id, reopened } of agents) await followSession(id, reopened, closed);
    const [newParent, newFirst, newSecond] = agents.map(({ id, reopened }) => as(id, reopened));
    expect(childOf(newParent, newFirst)).toBe(true);
    expect(childOf(newFirst, newParent)).toBe(false);
    expect(canMessage(newFirst, newSecond)).toBe(true);
    expect(canMessage(terminal(), newFirst)).toBe(false);
    expect(canMessage(as(agents[0].id, agents[0].pane), newFirst)).toBe(false);
  });

  test(`/new does not inherit the connections of the session it replaced, which keeps them (links ${named ? "name" : "do not name"} sessions)`, async () => {
    const [parent, child, elsewhere] = [terminal(), terminal(), terminal()];
    const [before, after, childId] = [randomUUID(), randomUUID(), randomUUID()];
    recordChild(named ? as(before, parent) : parent, named ? as(childId, child) : child);
    await followSession(after, parent, closed, before);
    expect(childOf(as(after, parent), as(childId, child))).toBe(false);
    expect(childOf(as(before, parent), as(childId, child))).toBe(true);
    await followSession(after, elsewhere, closed);
    expect(childOf(as(after, elsewhere), as(childId, child))).toBe(false);
    expect(childOf(as(before, parent), as(childId, child))).toBe(true);
  });
}

test("links stay put while the session is still open in the old terminal", async () => {
  const [parent, child, copy] = [terminal(), terminal(), terminal()];
  const id = randomUUID();
  recordChild(parent, child);
  await followSession(id, child, closed);
  await followSession(id, copy, async () => true);
  expect(childOf(parent, as(id, child))).toBe(true);
  expect(childOf(parent, as(id, copy))).toBe(false);
});

test("two simultaneous reopens of one session leave its links with the terminal that is remembered", async () => {
  const [parent, child, one, two] = [terminal(), terminal(), terminal(), terminal()];
  const id = randomUUID();
  recordChild(parent, child);
  await followSession(id, child, closed);
  await Promise.all([followSession(id, one, closed), followSession(id, two, closed)]);
  const next = terminal();
  await followSession(id, next, closed);
  expect(childOf(parent, as(id, next))).toBe(true);
});

test("an idle session's links and the sessions they name count as read, others do not", async () => {
  const [parent, child, stranger] = [terminal(), terminal(), terminal()].map((pane) => as(randomUUID(), pane));
  const childId = randomUUID(), linked = as(childId, child);
  recordChild(parent, linked);
  recordChild(parent, stranger);
  await followSession(childId, child, closed);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const path = (name: string) => join(tmpdir(), `pi-peer-links-${process.getuid!()}`, name);
  const files = [`child-${hash(child.pane)}.json`, `session-${hash(childId)}.json`, `child-${hash(stranger.pane)}.json`].map(path);
  const old = new Date(Date.now() - 4 * 86_400_000);
  for (const file of files) utimesSync(file, old, old);
  keepLinks(linked);
  expect(files.map((file) => statSync(file).atimeMs > Date.now() - 60_000)).toEqual([true, true, false]);
  expect(statSync(files[1]).mtimeMs).toBe(old.getTime());
});
