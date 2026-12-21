import type { AgentActivityOutcome, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { activityKeywords, activitySummary } from "./activity-summary.ts";
import { BASH_PENDING_EVENT, GITHUB_WATCH_EVENT } from "./activity-signals.ts";
import { redactSensitiveText } from "../advisor/context.ts";
import { getJevModel, scrub } from "./jev.ts";
import { mux, selfIdentity } from "./mux.ts";

const phases = {
  planning: "Designing or scoping work", investigating: "Researching or diagnosing",
  implementing: "Making changes", building: "Compiling or packaging", testing: "Running checks or tests",
  reviewing: "Assessing existing work for correctness", working: "Other or unclear",
};
const intents = {
  user: "A human must answer, decide, approve or act before progress can continue. Not an optional offer.",
  orchestrator: "Waiting for the launching primary or parent agent, not a human",
  peers: "Waiting for another workspace agent to respond or finish",
  subagents: "Waiting for delegated subagent results", jobs: "Waiting for a background command",
  ci: "Waiting for workflow runs or CI checks", pr: "Waiting for pull request review, approval or merge",
  done: "Finished or reporting an outcome; monitoring alone is not a wait",
};
type Phase = keyof typeof phases;
type Intent = keyof typeof intents;
type Display = Phase | Intent | "idle" | "failed";

async function classify<T extends Record<string, string>>(ctx: ExtensionContext, criteria: T, instructions: string, text: string) {
  const signal = AbortSignal.timeout(2500);
  try {
    const model = await getJevModel(ctx, signal);
    if (!model || signal.aborted) return;
    const result = await ctx.modelRegistry.classify(model, {
      state: { text: scrub(redactSensitiveText(text)).slice(0, 1000) },
      questions: { activity: { type: "choice", instructions, criteria } },
    }, { signal, timeoutMs: 2500, maxRetries: 0 });
    const answer = result.answers.activity;
    if (!signal.aborted && result.stopReason === "stop" && answer?.type === "choice" && answer.confidence >= 0.75 &&
        answer.confidence <= 1 && Object.hasOwn(criteria, answer.choice)) return answer.choice as keyof T;
  } catch { /* Display hints must not affect execution. */ }
}

function toolPhase(name: string, args: { command?: string }): Phase | "orchestrator" | undefined {
  if (name === "ask_parent") return "orchestrator";
  if (["edit", "write", "lsp_fix"].includes(name)) return "implementing";
  if (["read", "grep", "find", "ls", "web_search", "lsp_diagnostics"].includes(name)) return "investigating";
  if (name !== "bash") return;
  const command = String(args?.command ?? "").slice(0, 512);
  if (/\b(?:test|pytest|vitest|jest|typecheck|tsc|lint|check)\b/.test(command)) return "testing";
  if (/\b(?:build|make|cmake|compile|xcodebuild)\b/.test(command)) return "building";
  if (/\b(?:git diff|gh pr (?:diff|review))\b/.test(command)) return "reviewing";
  if (/\b(?:rg|grep|cat|ls|find|git (?:log|show|status))\b/.test(command)) return "investigating";
}

function explicitWait(dependency: string, final: string, jobs: number): Intent | undefined {
  const target = dependency.replace(/^(?:the|my|our|your)\s+/i, "");
  if (/^(?:orchestrator|launching primary|parent agent)\b/i.test(target)) return "orchestrator";
  if (/^(?:peers?|workspace agents?)\b/i.test(target)) return "peers";
  if (/^(?:ci|checks?|workflows?)\b/i.test(target)) return "ci";
  if (/^build\b/i.test(target)) return jobs ? "jobs" : "ci";
  if (/^(?:pr|pull request|review|merge)\b/i.test(target)) return "pr";
  if (/^(?:you\b|your (?:approval|go[- ]ahead|decision|confirmation|input|answer|choice|permission|sign[- ]off)\b)/i.test(dependency)
    || /\b(?:please (?:approve|confirm|choose)|let me know (?:which|what|whether|how))\b/i.test(final)) return "user";
}

export function registerActivity(pi: ExtensionAPI) {
  const { backend, id, role } = selfIdentity();
  if (backend !== "core" || !id) return;
  let enabled = false;
  let generation = 0;
  let jobs = 0, subagents = 0, prs = 0, runs = 0;
  let prompt = "", final = "";
  let outcome: AgentActivityOutcome | undefined;
  let phase: Phase = "working";
  let settled: Display | undefined = "idle";
  let modal = false;
  const tools = new Map<string, Display | undefined>();
  let displayed: Display | undefined = "idle";
  let writes = Promise.resolve();
  let revision = 0;
  const publish = (tokens: Record<string, string | null>) => {
    // Serialize socket writes and collapse superseded snapshots behind a slow request.
    const change = ++revision;
    writes = writes.then(async () => {
      if (change !== revision) return;
      const send = () => mux().reportMetadata(pi, id, "pi-routing:activity", tokens);
      try { await send(); }
      catch {
        if (!enabled || change !== revision) return;
        await new Promise(resolve => setTimeout(resolve, 150));
        if (!enabled || change !== revision) return;
        try { await send(); }
        catch { if (enabled && change === revision) displayed = undefined; }
      }
    });
    return writes;
  };
  let headline = "", since = "", keywords = "";
  const snapshot = () => {
    if (!enabled || !displayed) return;
    const waiting = displayed !== "done" && Object.hasOwn(intents, displayed);
    void publish({ activity: waiting ? "waiting" : displayed, "activity-since": since, "activity-summary": headline,
      "waiting-on": waiting ? displayed : null, attention: displayed === "user" ? "user" : null });
  };
  const summary = activitySummary(pi, text => {
    if (headline === text) return;
    headline = text;
    snapshot();
  }, async (ctx, text) => {
    const fit = await classify(ctx, { keep: "The phrase still fits the latest work", change: "The focus materially changed" },
      "Does the first line describe the latest action and subject? Prioritize latest and keywords over earlier tools, phase or title.", text);
    return fit && fit === "keep";
  });
  const render = () => {
    if (!enabled) return;
    const foreground = [...tools.values()].findLast(value => value !== undefined);
    const next = modal ? "user" : settled ?? foreground ?? phase;
    if (next === displayed) return;
    displayed = next;
    since = String(Date.now());
    headline = "";
    summary.clear();
    snapshot();
  };
  const pending = () => jobs ? "jobs" : subagents ? "subagents" : "idle";
  const refreshWait = () => {
    if ((settled === "jobs" && !jobs) || (settled === "subagents" && !subagents)) settled = pending();
    if ((settled === "ci" && !runs && !prs) || (settled === "pr" && !prs)) settled = "idle";
    render();
  };
  pi.events.on(BASH_PENDING_EVENT, data => {
    jobs = (data as { pending: number }).pending;
    refreshWait();
  });
  pi.events.on(GITHUB_WATCH_EVENT, data => {
    ({ prs, runs } = data as { prs: number; runs: number });
    refreshWait();
  });
  pi.on("session_start", (_event, ctx) => { enabled = ctx.mode === "tui"; summary.clear(true); });
  pi.on("message_start", event => {
    if (enabled && event.message.role === "user") { keywords = ""; summary.clear(true); }
  });
  pi.on("message_end", event => {
    if (!enabled || modal || settled || event.message.role !== "assistant") return;
    const part = event.message.content.findLast(part => part.type === "text");
    keywords = part?.type === "text" ? activityKeywords(part.text) : "";
  });
  pi.on("before_agent_start", event => { prompt = enabled && "prompt" in event ? event.prompt.slice(0, 1000) : ""; });
  pi.on("agent_start", (_event, ctx) => {
    if (!enabled) return;
    const current = ++generation;
    keywords = "";
    summary.clear(true);
    settled = undefined;
    outcome = undefined;
    final = "";
    tools.clear();
    phase = "working";
    render();
    const task = prompt;
    prompt = "";
    if (!task) return;
    // Let concrete tools win before asking Jev once about an otherwise ambiguous run.
    setTimeout(() => {
      if (current !== generation || phase !== "working") return;
      void classify(ctx, phases, "What phase does the current request call for?", task).then(answer => {
        if (answer && current === generation) { phase = answer; render(); }
      });
    }, 1500).unref();
  });
  pi.on("tool_execution_start", (event, ctx) => {
    if (!enabled) return;
    const signal = toolPhase(event.toolName, event.args);
    tools.set(event.toolCallId, signal);
    if (signal) {
      generation++;
      if (signal !== "orchestrator") phase = signal;
    }
    render();
    if (!modal && !settled && displayed && Object.hasOwn(phases, displayed) && !process.env.PI_SUBAGENT_MODE && role !== "helper") {
      summary.tool(ctx, displayed, keywords, event.toolName, event.args);
      keywords = "";
    }
  });
  pi.on("tool_execution_end", event => {
    const previous = tools.get(event.toolCallId);
    tools.delete(event.toolCallId);
    if (event.toolName === "bash" && event.result?.structuredContent?.status === "running" && previous === phase) phase = "working";
    render();
  });
  pi.on("ui_prompt_start", () => { keywords = ""; modal = true; render(); });
  pi.on("ui_prompt_end", () => { modal = false; render(); });
  pi.on("turn_end", event => {
    if (!enabled || event.message.role !== "assistant") return;
    final = event.message.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim().slice(-1000);
    outcome = event.outcome;
  });
  pi.on("agent_before_settle", event => { summary.clear(); outcome = event.outcome; });
  pi.on("agent_settled", (event, ctx) => {
    if (!enabled) return;
    const current = ++generation;
    tools.clear();
    if (("aborted" in event && event.aborted) || outcome === "aborted") settled = "idle";
    else if (outcome === "error") settled = "failed";
    else if (!final || (jobs && process.env.PI_ROUTED_ASSIGNMENT_ID)) settled = pending();
    else {
      const dependency = final.match(/\b(?:waiting (?:on|for)|awaiting|blocked (?:on|by)|need(?= you(?:r)?\b))\s+([^.;,!?\n]+)/i)?.[1] ?? "";
      const explicit = explicitWait(dependency, final, jobs);
      if (explicit) settled = explicit;
      else if (/\?\s*$/.test(final)) settled = "user";
      else if (dependency && !jobs && !subagents && (runs || prs)) settled = runs ? "ci" : "pr";
      else settled = dependency ? pending() : "done";
      if (!explicit && (dependency || /\?|\b(?:please|approval|decision|once|until|pending|blocked|respond|confirm|let me know)\b/i.test(final))) {
        void classify(ctx, intents, "What, if anything, actually blocks the assistant's next step in this final reply?", final).then(answer => {
          if (current !== generation || !answer) return;
          settled = answer;
          refreshWait();
        });
      }
    }
    refreshWait();
  });
  pi.on("session_shutdown", async event => {
    if (!enabled) return;
    enabled = false;
    summary.clear();
    generation++;
    jobs = subagents = runs = prs = 0;
    modal = false;
    displayed = settled = "idle";
    prompt = final = keywords = "";
    tools.clear();
    await publish({ activity: null, "activity-summary": null, "activity-since": null, "waiting-on": null, attention: null,
      subagents: null, session: null, "session-id": null, ...(event.reason === "reload" ? {} : { owner: null }) });
  });
  return (count: number) => { subagents = count; refreshWait(); };
}
