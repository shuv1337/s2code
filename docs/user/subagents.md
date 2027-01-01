# Subagents and delegation

S2Code supports running parallel agents—either spawned natively by a provider or delegated through S2Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Coordinate work across projects

Turn on **Project orchestration** in **Settings → Labs** for the environment that contains your projects. Open **Orchestrator** at the top of the thread list. You can start with a plain request.

> Rename the field `name` to `displayName` in the API and Web projects. Test both. Stop before merging.

Name each project and say what needs to stay on hold. The Orchestrator can use an available model for each assignment, or you can request a specific one. If that model is unavailable, the assignment stays on hold while independent work can continue. Code changes run in separate Git worktrees. Research can use a shared checkout.

Assignments inherit the Orchestrator's [permission mode](./permission-modes.md) within the limits of the project, provider, and organization. Research stays in plan mode. A new Orchestrator starts in your default mode. Choose **Full access** in the composer to let assignments work with fewer approvals; changes apply with your next message, and a provider or narrower request for nested work can still ask for approval or limit access.

Open the assignment in the destination project to review the result or send a follow-up in the same thread. If running threads are grouped under **Working**, expand that section. Check each assignment's mode or follow its link to answer questions and review approvals in **Lineage** or **Agents** on mobile.

The Orchestrator card shows the current access mode and any change pending for your next message. Choose **Details** or type `/orchestrator` to check access and supervised workers. The command runs locally. You can dismiss the card for the session. It returns when you start a fresh session with `/clear` on providers that support it.

A supervised thread shows **Supervised by** above its composer, listing the threads that oversee it from the top down. Select one to open it, including one on a linked machine. A supervisor on a machine this device can't reach is named but doesn't open. A lead lists workers from another machine only while both machines are connected and linked to each other. A request waiting in a supervised thread also names that thread; select the name to open it.

To change who supervises what, open a thread's menu or the command palette and choose **Lead supervision**. You can make a thread a lead or project manager, put it under a lead, detach it, move a lead to another thread or a new one, or retire a lead. A lead's agents list also offers **Supervise** and **Detach** for its own workers. Each change offers **Undo** for a few seconds; Undo is withdrawn if supervision changes elsewhere first, so it never overwrites someone else's change. A supervised thread can't have more access than its lead, so raise the lead's permission mode first if a choice is unavailable. Supervision changes apply to threads on the same machine as the lead.

Turning off the Lab removes the top entry and stops new project dispatches. Existing work continues, and turning it back on returns you to the same conversation.

## Two kinds of subagents

| Type                          | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **S2Code-delegated subagent** | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent**  | Spawned internally by Claude, Codex, Cursor, Grok Build, GitHub Copilot, Antigravity, fx, or Pi                                                                      | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Fewer status updates**: Turn on **Settings → Labs → Fold background updates** on each device to fold short subagent and pull request updates once a newer reply replaces them. Answers to your messages and longer updates stay in view.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Deleting**: On web and desktop, open the subagent in the main view and choose **Delete** from its title menu. On mobile, touch and hold a finished subagent in **Agents** and choose **Delete**.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **Speed**: `service_tier` in Codex's `config.toml` does not turn on Fast or Ultrafast for a task on a different model than its parent. Those speeds need the agent to pick them, or you to save them with your default or fallback model.
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).
