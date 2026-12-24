import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requestCore } from "./core-socket.ts";

/** The machine in a core terminal address (`fedora/t7`), as named by `hc machine ls`; undefined for this one. */
export const machineOf = (address?: string) => address?.includes("/") ? address.slice(0, address.indexOf("/")) : undefined;

/** `pi` with an `exec` that runs on `machine`, starting in its home folder. Without a machine, `pi` itself. */
export const onMachine = (pi: ExtensionAPI, machine?: string): ExtensionAPI => !machine ? pi : {
  ...pi,
  exec: async (command, args, options) => {
    const timeout = options?.timeout ?? 60_000;
    const ran = await requestCore("machine.exec", { argv: [command, ...args], on: machine, cwd: options?.cwd, timeout: Math.ceil(timeout / 1000) }, timeout + 10_000);
    const text = (data: string) => Buffer.from(data, "base64").toString("utf8");
    return { code: ran.truncated ? 1 : ran.code ?? 1, stdout: text(ran.stdout), stderr: text(ran.stderr), killed: ran.timed_out, truncated: ran.truncated };
  },
};
