import { existsSync } from "node:fs";
import { onLines, RELAY_READY, startPeerBridge, type BridgeEnds } from "./peer-bridge.ts";
import { canMessage } from "./peer-links.ts";
import { peerInboxAnswers, peerInboxPath } from "./peer-messages.ts";

// The far end of a peer connection, started over ssh by openPeerBridge and alive only as long as it.
const ends: BridgeEnds = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64url").toString("utf8"));
if (!existsSync(peerInboxPath(ends.local))) {
  console.error(`${ends.local} is not running a Pi session with p3`);
  process.exit(1);
}
const bridge = await startPeerBridge(ends, (line) => { process.stdout.write(`${line}\n`); });
const stop = () => { bridge.close(); process.exit(0); };
onLines(process.stdin, bridge.receive, stop);
process.stdin.on("end", stop);
process.stdout.on("error", stop);
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(signal, stop);
// The agent on this side disconnects by removing the link. A reload briefly closes its inbox; a crash leaves it dead.
let unanswered = 0;
setInterval(async () => {
  if (bridge.replaced() || !canMessage({ pane: ends.local, terminal: ends.local }, { pane: ends.remote, terminal: ends.remote })) stop();
  unanswered = await peerInboxAnswers(peerInboxPath(ends.local)) ? 0 : unanswered + 1;
  if (unanswered >= 15) stop();
}, 2000);
process.stdout.write(`${RELAY_READY}\n`);
