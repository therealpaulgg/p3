import { spawn } from "node:child_process";
import { requestCore } from "./core-socket.ts";
import { onLines, quoteFar, RELAY_READY, startPeerBridge, type BridgeEnds, type PeerBridge } from "./peer-bridge.ts";

const RELAY = "~/.pi/agent/git/github.com/therealpaulgg/p3/extensions/routing/peer-relay.ts";

async function sshTarget(address: string): Promise<string> {
  const name = address.slice(0, address.indexOf("/"));
  const { machines } = await requestCore("machine.list", {});
  const machine = machines.find((entry: { name: string }) => entry.name === name);
  if (!machine || machine.via) throw new Error(`${name} is not a machine Herdr Core reaches over ssh`);
  return machine.target;
}

/** Connects a local agent to `ends.remote` (`machine/t7`). `self` is how the far agent addresses this one. */
export async function openPeerBridge(ends: BridgeEnds, self: string, onClose: (reason: string) => void): Promise<() => void> {
  const target = await sshTarget(ends.remote);
  const far: BridgeEnds = { local: ends.remote.slice(ends.remote.indexOf("/") + 1), remote: self, task: ends.task };
  const encoded = Buffer.from(JSON.stringify(far)).toString("base64url");
  const child = spawn("ssh", [
    "-T", "-a", "-x", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ClearAllForwardings=yes",
    "--", target, `exec "$SHELL" -lc 'exec node ${RELAY} ${encoded}'`,
  ], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
  child.stdin.on("error", () => {});

  let bridge: PeerBridge | undefined;
  const exited = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("close", (code) => resolve(stderr.trim() ? quoteFar(stderr.trim()) : `ssh exited with code ${code}`));
  });
  try {
    bridge = await startPeerBridge(ends, (line) => { child.stdin.write(`${line}\n`); });
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      const timer = setTimeout(() => reject(new Error(`Timed out connecting to ${ends.remote}`)), 20_000);
      onLines(child.stdout, (line) => {
        if (ready) bridge!.receive(line);
        else if (line === RELAY_READY) { ready = true; clearTimeout(timer); resolve(); }
      }, () => child.kill());
      void exited.then((reason) => { clearTimeout(timer); reject(new Error(`Cannot connect to ${ends.remote}: ${reason}`)); });
    });
  } catch (error) {
    bridge?.close();
    child.kill();
    throw error;
  }
  let closing = false;
  void exited.then((reason) => { bridge.close(); if (!closing) onClose(reason); });
  return () => { closing = true; bridge.close(); child.kill(); };
}
