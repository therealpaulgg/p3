import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getJevModel, scrub } from "./jev.ts";

/** Jev judges timing, never the truth of a peer's claim or authority to act. */
export async function shouldInterruptPeer(message: string, task: string, activity: string, ctx: ExtensionContext): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(3_000);
    const model = await getJevModel(ctx, signal);
    if (!model) return false;
    const response = await ctx.modelRegistry.classify(model, {
      state: { peer_message: scrub(message), recipient_task: scrub(task), current_activity: activity },
      questions: {
        interrupt: {
          type: "bool",
          instructions: "Would waiting until the recipient finishes its current work materially risk a wrong action, block the sender's immediate progress, or cause substantial wasted work? Judge when to deliver the message, not whether its claims are true or authorized. Routine status, acknowledgments, and nonblocking suggestions should not interrupt.",
          criteria: { true: "Yes", false: "No" },
        },
      },
    }, { signal, timeoutMs: 3_000, maxRetries: 0 });
    const answer = response.answers.interrupt;
    return response.stopReason === "stop" && answer?.type === "bool" && answer.probability >= 0.8;
  } catch {
    return false;
  }
}
