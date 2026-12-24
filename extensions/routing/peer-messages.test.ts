import { expect, test } from "bun:test";
import { formatPeerInbox } from "./peer-messages.ts";

test("a busy inbox returns bounded previews and stable access to older messages", () => {
  const entries = Array.from({ length: 500 }, (_, i) => ({
    state: "acknowledged" as const,
    message: { id: String(i), senderPane: "t10", text: `${i}: ${"x".repeat(3980)} end` },
  }));
  const page = formatPeerInbox(entries, {});
  expect(page.length).toBeLessThan(3000);
  expect(page).toContain("#500 ");
  expect(page).not.toContain("#490 ");
  expect(page).not.toContain(" end");
  entries.push({ ...entries[0], message: { ...entries[0].message, id: "new" } });
  const older = formatPeerInbox(entries, { before: 491 });
  expect(older).toContain("#490 ");
  expect(older).not.toContain("#491 ");
  expect(formatPeerInbox(entries, { message: 490 })).toContain(entries[489].message.text);
});
