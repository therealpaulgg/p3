import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { canMessage, childOf, connectSiblings, followSession, recordChild } from "./peer-links.ts";

const terminal = () => { const pane = `t${randomUUID()}`; return { pane, terminal: pane }; };
const gone = async () => "gone" as const;

test("a coordinator and its agents keep exactly their connections when all are reopened in new terminals", async () => {
  const [parent, first, second, stranger] = [terminal(), terminal(), terminal(), terminal()];
  const sessions = [parent, first, second].map((pane) => ({ id: randomUUID(), pane, reopened: terminal() }));
  recordChild(parent, first);
  recordChild(parent, second);
  connectSiblings(parent, first, second, "test");
  for (const { id, pane } of sessions) await followSession(id, pane, gone);
  for (const { id, reopened } of sessions) await followSession(id, reopened, gone);
  const [newParent, newFirst, newSecond] = sessions.map((session) => session.reopened);
  expect(childOf(newParent, newFirst)).toBe(true);
  expect(childOf(newFirst, newParent)).toBe(false);
  expect(canMessage(newFirst, newSecond)).toBe(true);
  expect(canMessage(stranger, newFirst)).toBe(false);
  expect(canMessage(parent, newFirst)).toBe(false);
});

for (const found of ["other", "same session"] as const) {
  test(`links stay put when the old terminal runs ${found}`, async () => {
    const [parent, child, copy] = [terminal(), terminal(), terminal()];
    const id = randomUUID();
    recordChild(parent, child);
    await followSession(id, child, gone);
    await followSession(id, copy, async () => found);
    expect(childOf(parent, child)).toBe(true);
    expect(childOf(parent, copy)).toBe(false);
  });
}
