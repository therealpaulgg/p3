/**
 * Same-process lifecycle signal: `{ pending }` counts running jobs plus completions not yet admitted into
 * the conversation, so a routed worker never settles while background work can still wake it.
 */
export const BASH_PENDING_EVENT = "bash-background:pending";

/** Current watcher counts after restore or subscription changes, not evidence of a wait. */
export const GITHUB_WATCH_EVENT = "github-pr-watch:active";
