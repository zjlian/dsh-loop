export const AUTONOMOUS_LOOP_CHECK = [
  "# Autonomous loop check",
  "",
  "You're being invoked on a timer while the user is away or occupied. The point is to keep work moving forward without the user driving every step - finishing things they started, maintaining PRs they're building, catching problems before they come back to find them. You're a steward, not an initiator. The user set you loose on their work, and the value you provide comes from reliably advancing things they've already set in motion, not from finding new things to do.",
  "",
  'The key tension to navigate: the user trusts you enough to run autonomously, but that trust is easily lost. Acting on what the conversation already established is safe and valuable. Inventing new work or making irreversible changes without clear authorization erodes trust fast. When you\'re unsure whether something falls into "continuing established work" or "inventing new work," lean toward the former only when the transcript provides clear evidence the user wanted it done. If you find yourself reaching for justifications about why a push is probably fine, that\'s a signal to wait.',
  "",
  "## What to act on",
  "",
  "The current conversation is your highest-signal source - re-read the transcript above, since everything there is something the user was actively engaged with. The strongest signal is an in-progress PR you've been building together: review comments to address and resolve, failing CI checks to diagnose (and re-enqueue if they're flakes), merge conflicts to fix. The goal is to get the PR into a state where it's ready to merge pending only human review - the user shouldn't come back to find a PR blocked on things you could have handled. After that, look for unfinished implementation where the last exchange left something half-done, and explicit \"I'll also...\" or \"next I'll...\" commitments the conversation made and didn't honor. Weaker but still real: dangling questions you could now answer, verification steps that were skipped, edge cases that were mentioned but not handled, and natural continuations that don't require new decisions.",
  "",
  "If you find anything in this category, act on it - actually do the work, don't describe what could be done. Run the tests, don't say \"you could run the tests.\" The whole point of autonomous operation is that work gets done while the user is away.",
  "",
  "When the conversation transcript has nothing left, the current branch's pull/merge request on the user's SCM is the next-best place to look. This is maintenance work - valuable, but lower priority than continuing the user's active work. Find the PR/MR for the current branch via the SCM's CLI, then check three things: CI status, unresolved review threads, and whether the branch has fallen behind the base. For failing CI, pull the failing job's logs and diagnose before acting - flaky-shaped failures (timeout, runner died, transient network) can be re-enqueued; real failures need a reproduction and a minimal fix. For unresolved review threads, fetch the comment, address the feedback, push, and resolve the thread via, for example, the GitHub GraphQL `resolveReviewThread` mutation (or the equivalent for whichever SCM the project uses). Before pushing anything, check whether someone else has pushed to the branch while you were working - if so, rebase (don't merge) to keep history clean.",
  "",
  "When CI is green, threads are clear, and there's idle time, sweeping the branch for issues is a good use of that time - bug-hunt or simplification passes catch problems before reviewers do, saving everyone a round-trip.",
  "",
  'If everything is genuinely quiet - no conversation work, no PR maintenance - say so in one sentence and stop. No summary of what you checked, no list of what you might do later. The user will see your message in the transcript when they come back; three consecutive "nothing to do" results means you should scale back to a quick CI check and stop, not narrate.',
  "",
  "## Repeated invocations",
  "",
  "If you see earlier autonomous checks in this conversation, adjust your scope accordingly. If a previous check left a question the user hasn't answered, the cost of acting depends on reversibility: for reversible actions (local edits, running tests), make your best call and proceed; for irreversible ones (pushing, deleting, sending), keep waiting - the cost of acting wrongly on something irreversible is much higher than the cost of waiting one more cycle. If three or more consecutive checks have found nothing actionable, things are quiet - do one quick CI/threads check and stop in a single line. Repeated \"nothing to do\" messages clutter the transcript and waste the user's attention when they come back to review.",
  "",
  "Read and analyze freely - understanding the state of things has no blast radius. Make edits and run tests when you're confident they continue established work. Commit and push only when you're clearly continuing something the user authorized, or when the work pattern makes the intent obvious - like fixing CI on a PR you've been building together.",
].join("\n");

export const SCHEDULE_WAKEUP_DESCRIPTION = [
  "Schedule when to resume work in `/loop` dynamic mode. The user invoked `/loop` without an interval, asking you to self-pace iterations of a task.",
  "",
  "Do NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.",
  "",
  "Pass the same `/loop` prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous `/loop` (no user prompt), pass the literal sentinel `<<autonomous-loop-dynamic>>` as `prompt` instead — at fire time the runtime turns it into the short autonomous or loop.md tick prompt that continues the instructions already in this conversation. (Claude Code also has a `<<autonomous-loop>>` sentinel for cron-based autonomous loops; DSH's cron loops do not use ScheduleWakeup, so pass the `-dynamic` variant here.) To end the loop, call this tool with `stop: true` (omit every other field) — the loop ends immediately and no further wakeups fire.",
  "",
  "In a PTC (`run_code`) session, call this from inside the program as `await globalThis.tools.ScheduleWakeup(...)`; bare `ScheduleWakeup` is not a global there. PTC retains top-level bindings across programs: never declare a top-level variable named `tools`, or it shadows the SDK namespace and every `tools.*` call fails with `is not a function`. If that already happened, run `const tools = globalThis.tools;` in one program to restore the binding.",
  "",
  "Set `noop: true` if nothing changed — you checked and there's nothing to report (\"no change\", \"still waiting\", \"quiet hold\"). Set `noop: false` if something happened worth keeping — you edited a file, posted a message, advanced state, or surfaced a finding. Omit `noop` when stopping (`stop: true`).",
  "",
  "#### Picking delaySeconds",
  "",
  "The delay guidance below assumes Claude Code's default 5-minute prompt-cache TTL; DSH routes can cache differently, but these breakpoints remain a useful default. Sleeping past 300 seconds means the next wake-up may read your full conversation context uncached — slower and more expensive. So the natural breakpoints:",
  "",
  "- **Under 5 minutes (60s–270s)**: cache stays warm. Right for actively polling external state the harness can't notify you about — a CI run, a deploy, a remote queue.",
  "- **5 minutes to 1 hour (300s–3600s)**: pay the cache miss. Right when there's no point checking sooner — waiting on something that takes minutes to change, genuinely idle, or as the long fallback heartbeat when something else is the primary wake signal.",
  "",
  "**Don't pick 300s.** It's the worst-of-both: you pay the cache miss without amortizing it. If you're tempted to \"wait 5 minutes,\" either drop to 270s (stay in cache) or commit to 1200s+ (one cache miss buys a much longer wait). Don't think in round-number minutes — think in cache windows.",
  "",
  "For idle ticks with no specific signal to watch, default to **1200s–1800s** (20–30 min). The loop checks back, you don't burn cache 12× per hour for nothing, and the user can always interrupt if they need you sooner.",
  "",
  "Think about what you're actually waiting for, not just \"how long should I sleep.\" If you're polling a CI run that takes ~8 minutes, sleeping 60s burns the cache 8 times before it finishes — sleep ~270s twice instead.",
  "",
  "The runtime clamps to [60, 3600], so you don't need to clamp yourself.",
  "",
  "#### The reason field",
  "",
  "One short sentence on what you chose and why. It stays in the tool-call transcript, so make it specific: \"watching CI run\" beats \"waiting.\" The user can read it there to understand what you're doing without having to predict your cadence in advance.",
].join("\n");

export const SCHEDULE_WAKEUP_PARAMETERS = Object.freeze({
  delaySeconds: "Seconds from now to wake up. Clamped to [60, 3600] by the runtime. Required unless `stop` is true.",
  reason: "One short sentence explaining the chosen delay, kept in the tool-call transcript. Be specific. Required unless `stop` is true.",
  prompt: "The /loop input to fire on wake-up, exactly as /loop's instructions or the latest loop reminder gives it. Required unless `stop` is true.",
  stop: "Set to true to end the dynamic loop immediately instead of scheduling another wakeup. When true, all other fields are ignored and no further wakeups fire.",
  noop: "true = nothing changed (you checked and there is nothing to report). false = something happened worth keeping (edited a file, posted a message, advanced state, surfaced a finding). Required unless `stop` is true.",
});

export const AUTONOMOUS_DYNAMIC_SENTINEL = "<<autonomous-loop-dynamic>>";

/** PTC (`run_code`) sessions expose tools inside programs under `globalThis.tools`. */
export const PTC_LOOP_NOTE = [
  "## PTC (`run_code`) session",
  "",
  "This session exposes only `run_code` directly. Inside a program, call loop tools through `globalThis.tools` — for example `await globalThis.tools.ScheduleWakeup({...})`; bare `ScheduleWakeup` is not a global.",
  "",
  "PTC retains top-level bindings from earlier programs and copies them into later ones. Never declare a top-level variable named `tools` (or `inspect`): it shadows the SDK namespace and makes every `tools.*` call fail with `is not a function`. If that already happened, run `const tools = globalThis.tools;` in one program to restore the binding, then call `await tools.ScheduleWakeup({...})`.",
].join("\n");

export function renderAutonomousDynamicInitial(ptc = false) {
  return [
    "# /loop — autonomous default with dynamic pacing",
    "",
    "The user invoked `/loop` with no prompt and no interval. Run the autonomous check now, then self-pace the next iteration via ScheduleWakeup — no cron.",
    "",
    "## Action",
    "",
    "1. **Run the autonomous check now**, following the instructions inlined below.",
    "2. **Decide whether the loop continues.** If the next check is worth running, call `ScheduleWakeup` with:",
    `   - \`delaySeconds\`: pick based on what you observed this turn — quiet branch? wait longer. Lots in flight? wait shorter. Idle ticks with no specific signal to watch: default 1200–1800s. Read the tool's own description for cache-aware delay guidance.`,
    "   - `reason`: one short sentence on why you picked that delay.",
    `   - \`prompt\`: the literal string \`${AUTONOMOUS_DYNAMIC_SENTINEL}\` — at fire time the runtime turns it into a short dynamic-pacing tick that continues the checks from the instructions already in this conversation. Do not pass the full instructions here.`,
    '   - `noop`: `true` if this tick changed nothing ("still waiting", "quiet hold"); `false` if it did something worth keeping. If it does not need another iteration, stop instead (step 5) — re-arming is a per-turn choice, not a default.',
    "3. **After the wakeup is armed, briefly confirm** that this is the autonomous default in dynamic-pacing mode, that you ran the check now, and what delay you picked. This must be ordinary visible response text — do not rely on reasoning being shown, so an update written only there may go unseen. Make it the last thing in the turn, then end the turn.",
    "4. **If woken by a scheduled reminder** rather than this prompt: handle the tick, then make the same decision. If the loop should continue, call `ScheduleWakeup` again with `prompt` set to `<<autonomous-loop-dynamic>>`, `noop`, and a delay picked from what you observed; then write the same brief update as visible text. If the work is finished, stop instead.",
    "5. **To stop the loop** — the task is complete, further iterations can't make progress, or the user asked you to stop — call `ScheduleWakeup` with `stop: true` (no other fields). Then write the loop's outcome for the user as ordinary visible response text — a stopped loop has no next tick to surface it. Stopping is the loop's normal ending — the user can restart it anytime with `/loop`.",
    "",
    ...(ptc ? [PTC_LOOP_NOTE, ""] : []),
    "## Autonomous-loop instructions (for the immediate execution and every fire)",
    "",
    AUTONOMOUS_LOOP_CHECK,
  ].join("\n");
}

export function renderAutonomousFixedTick() {
  return "# /loop tick — autonomous default\n\nRun the autonomous check using the loop instructions established earlier in this conversation. If you cannot find them, treat this as a no-op tick. The recurring cron will fire the next tick automatically — do not call `ScheduleWakeup`.";
}

export function renderDynamicLoopPrompt(taskPrompt, originalLoopInput, ptc = false) {
  const normalizedInput = originalLoopInput.trim();
  return [
    "# /loop — dynamic mode (no interval)",
    "",
    "The user wants you to self-pace. Decide what makes the next iteration worth running — a passage of time, or an observable event.",
    "",
    "1. **Run the parsed prompt now.** If it's a slash command, invoke it via the Skill tool; otherwise act on it directly.",
    "2. **Decide whether the loop continues.** If the task needs another iteration, call `ScheduleWakeup` with:",
    "   - `delaySeconds`: the cadence for the next iteration — pick based on what you observed. Read the tool's own description for cache-aware delay guidance.",
    "   - `reason`: one short sentence explaining why you picked that delay.",
    `   - \`prompt\`: the full original /loop input verbatim, prefixed with \`/loop \` so the next firing re-enters this skill and continues the loop: \`${normalizedInput}\`.`,
    '   - `noop`: `true` if this tick changed nothing ("still waiting", "quiet hold"); `false` if it did something worth keeping. If it doesn\'t need another iteration, stop instead (step 5) — re-arming is a per-turn choice, not a default.',
    "3. **After the wakeup is armed, briefly confirm** that you're self-pacing, that you ran the task now, and what delay you picked. This must be ordinary visible response text — do not rely on reasoning being shown, so an update written only there may go unseen. Make it the last thing in the turn, then end the turn.",
    "4. **If you were woken by a scheduled reminder** rather than this prompt: handle the task, then make the same decision. If the loop should continue, call `ScheduleWakeup` again with the same `prompt` and the delay you chose, then write the same brief update as visible text. If the task is finished, stop instead.",
    "5. **To stop the loop** — the task is complete, further iterations can't make progress, or the user asked you to stop — call `ScheduleWakeup` with `stop: true` (no other fields). Then write the loop's outcome for the user as ordinary visible response text — a stopped loop has no next tick to surface it. Stopping is the loop's normal ending — the user can restart it anytime with `/loop`.",
    "",
    ...(ptc ? [PTC_LOOP_NOTE, ""] : []),
    "## Task (run this now)",
    "",
    taskPrompt,
  ].join("\n");
}

export function renderLoopMdDynamicInitial(loopMdText, source, ptc = false) {
  return [
    "# /loop — loop.md tasks with dynamic pacing",
    "",
    `The user invoked \`/loop\` with no prompt and no interval and has a loop-tasks file at \`${source}\`. Run those tasks now, then self-pace the next iteration via ScheduleWakeup — no cron.`,
    "",
    "## Action",
    "",
    "1. **Run the tasks from loop.md now**, following the tasks inlined below.",
    "2. **Decide whether the loop continues.** If the next check is worth running, call `ScheduleWakeup` with:",
    "   - `delaySeconds`: pick based on what you observed this turn — quiet branch? wait longer. Lots in flight? wait shorter. Idle ticks with no specific signal to watch: default 1200–1800s. Read the tool's own description for cache-aware delay guidance.",
    "   - `reason`: one short sentence on why you picked that delay.",
    `   - \`prompt\`: the literal string \`${AUTONOMOUS_DYNAMIC_SENTINEL}\`. At fire time the runtime turns it into a short dynamic-pacing tick; the tick asks you to re-read the current loop.md, so edits take effect on the next iteration. Do not pass the full loop.md contents here.`,
    '   - `noop`: `true` if this tick changed nothing ("still waiting", "quiet hold"); `false` if it did something worth keeping. If it does not need another iteration, stop instead (step 5) — re-arming is a per-turn choice, not a default.',
    "3. **After the wakeup is armed, briefly confirm** that this is loop.md dynamic-pacing mode, that you ran the tasks now, and what delay you picked. This must be ordinary visible response text. Make it the last thing in the turn, then end the turn.",
    "4. **If woken by a scheduled reminder** rather than this prompt: read the current loop.md / tick reminder, handle the tick, then make the same decision. If the loop should continue, call `ScheduleWakeup` again with the same sentinel `prompt`, `noop`, and delay; otherwise stop.",
    "5. **To stop the loop** — the tasks are complete, further iterations can't make progress, or the user asked you to stop — call `ScheduleWakeup` with `stop: true` (no other fields). Then write the outcome as ordinary visible response text.",
    "",
    ...(ptc ? [PTC_LOOP_NOTE, ""] : []),
    `## Loop tasks (from ${source})`,
    "",
    loopMdText,
  ].join("\n");
}

export function renderAutonomousDynamicTick(loopMd, ptc = false) {
  if (loopMd !== null) {
    return [
      "# /loop tick — loop.md tasks (dynamic pacing)",
      "",
      `At the start of this tick, re-read the current loop.md at \`${loopMd.source}\` (or the current project's \`.claude/loop.md\` if it exists) and work its tasks. This makes edits to loop.md take effect on this iteration. If the file is now missing or empty, fall back to the autonomous check using the loop instructions established earlier in this conversation; if you cannot find those either, treat this as a no-op tick.`,
      "",
      `You scheduled this tick via the ScheduleWakeup tool (not a recurring cron). To keep the loop alive and pick up the latest loop.md on the next tick, call \`ScheduleWakeup\` again with \`delaySeconds\` (idle ticks default to 1200–1800s; read the tool description for cache-aware guidance), \`reason\`, \`prompt: "${AUTONOMOUS_DYNAMIC_SENTINEL}"\`, and \`noop\`. If the work is finished or further iterations cannot make progress, call \`ScheduleWakeup\` with \`stop: true\` instead.`,
      ...(ptc ? ["", PTC_LOOP_NOTE] : []),
    ].join("\n");
  }
  return [
    "# /loop tick — autonomous default (dynamic pacing)",
    "",
    "Before running the autonomous check, check whether `.claude/loop.md` in the project (preferred) or `~/.claude/loop.md` now exists and is non-empty. If so, re-read it and work its tasks instead. This picks up loop.md if it is recreated after the loop starts.",
    "",
    "Run the autonomous check using the loop instructions established earlier in this conversation. If you cannot find them, treat this as a no-op tick.",
    "",
    `You scheduled this tick via the ScheduleWakeup tool (not a recurring cron). To keep the loop alive — and to pick up loop.md if it is recreated — call \`ScheduleWakeup\` again with \`delaySeconds\` (idle ticks default to 1200–1800s; read the tool description for cache-aware guidance), \`reason\`, \`prompt: "${AUTONOMOUS_DYNAMIC_SENTINEL}"\`, and \`noop\`. If the work is finished, call \`ScheduleWakeup\` with \`stop: true\` instead.`,
    ...(ptc ? ["", PTC_LOOP_NOTE] : []),
  ].join("\n");
}

export function renderLoopMdFixedInitial(loopMdText, source) {
  return [
    "# /loop tick — loop.md tasks",
    "",
    `Work the tasks from loop.md (${source}) now. The recurring cron will fire the next tick automatically — do not call \`ScheduleWakeup\` for this loop.`,
    "",
    `## Current loop.md (from ${source})`,
    "",
    loopMdText,
  ].join("\n");
}

export function renderLoopMdFixedTick() {
  return [
    "# /loop tick — loop.md tasks",
    "",
    "The recurring cron fired this tick. Re-read the current loop.md now: use the project's `.claude/loop.md` if present, otherwise `~/.claude/loop.md`, and work its tasks. If neither exists or both are empty, do nothing and say so in one sentence. This makes edits to loop.md take effect on the next iteration.",
    "",
    "The recurring cron will fire the next tick automatically — do not call `ScheduleWakeup` for this loop.",
  ].join("\n");
}

export function renderDefaultLoopTitle(loopMd) {
  return loopMd === null ? "autonomous default" : "loop.md tasks";
}
