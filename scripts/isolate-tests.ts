import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";

// Tests started inside a Herdr terminal would otherwise launch real Pi sessions in the user's live Herdr,
// and write to the peer sockets and links that live agents keep in the temporary directory.
for (const name of Object.keys(process.env)) {
  if (/^(HC|HERDR|PI)_/.test(name)) delete process.env[name];
}
const temporary = mkdtempSync("/tmp/p3-"); // short: socket paths have a 104-character limit
process.env.TMPDIR = temporary;
afterAll(() => rmSync(temporary, { recursive: true, force: true }));
