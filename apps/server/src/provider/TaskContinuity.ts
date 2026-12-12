import type { ProviderDriverKind } from "@cafecode/contracts";

const TASK_CONTINUITY_GUIDANCE = `<club-code-task-continuity>
Keep the current unfinished task and accepted additions in scope when a new message arrives.
Treat additions and corrections as updates, not as replacement tasks.
Answer status questions and quick questions briefly. Answer substantive questions as requested, then resume unfinished work.
An explicit redirect, replacement, pause, or cancellation controls the affected work. Honor Stop.
For independent additions, use native subagents only when the task and current delegation settings permit them.
Reuse idle workers or free worker slots. Preserve running worker assignments unless explicitly redirected.
Share the existing worker capacity across the original task and all steers.
Keep any configured worker limit and native provider limit.
Do not create a new worker allowance for each message. Keep dependent work with the coordinator.
Give each worker a distinct, bounded task. Avoid conflicting edits. Wait for and verify required results before reporting completion.
If delegation is unavailable or not permitted, retain the addition and complete it without abandoning the current task.
Keep all existing tool, approval, and sandbox restrictions. Do not restart or interrupt active work merely to handle a message.
</club-code-task-continuity>`;

const CLAUDE_PERMISSION_GUIDANCE = `<club-code-permissions>
If the user has authorized the operation for the current task, use Claude's normal tool permission flow.
Do not ask for the same authorization again in chat.
A one-time tool approval applies only to that call.
Respect native permission prompts, denials, and sandbox restrictions.
If the message steers an active turn, continue within that turn's current permission mode.
Ask the user when the scope changes or a new decision is needed.
</club-code-permissions>`;

/** Append guidance only after the original user request has passed validation. */
export function withTaskContinuityGuidance(
  input: string | undefined,
  provider?: ProviderDriverKind,
): string {
  const guidance =
    provider === "claudeAgent"
      ? `${TASK_CONTINUITY_GUIDANCE}\n\n${CLAUDE_PERMISSION_GUIDANCE}`
      : TASK_CONTINUITY_GUIDANCE;
  return input === undefined ? guidance : `${input}\n\n${guidance}`;
}
