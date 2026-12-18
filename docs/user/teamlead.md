# TeamLead

Use TeamLead when you want one agent to plan work with you, assign tasks to workers and review their changes. You can follow the whole team from the lead thread.

## Start a team

If your project provides a [worktree setup action in `teamlead.json`](./teamlead-json.md#project-actions-scripts), review and import it in **Settings → Projects → Actions** before starting a team. Automatic setup requires **Full access**.

1. Open a Git project with at least one commit in the desktop or web app. Choose **New TeamLead** beside **New thread** in the sidebar, or search for **New TeamLead** in the command palette.
2. Choose a model that can use orchestration tools. Describe your goal, any constraints and how you want the team to check the result. To switch back to an ordinary thread before sending, choose **Remove the TeamLead role**.
3. Choose **TeamLead** in the thread header. Review the plan version, starting commit, worker assignments, dependencies and parallelism. Ask for changes in chat or choose **Approve and start** in the panel.

Each worker gets a separate Git worktree on the lead's machine. Workers start from the commit you confirmed. Uncommitted edits in your checkout stay there. If the starting commit changes, the lead asks you to confirm again.

## Answer questions and review changes

Open **Needs you** in the TeamLead panel to find blocked workers. For a question that doesn’t block work, expand the task under **Team**. Choose **Reserve for me** to keep the lead from answering. Reserved questions appear under **Needs you**, where you can choose **Answer in thread** or **Release to lead**. Permission requests always open in the worker thread.

A finished worker still needs review. Inspect its commit and checks, then request changes or approve the review. **Accept result** confirms that exact commit and lets dependent tasks start. Use **History** to inspect earlier attempts and decisions.

## Authorize a Git operation

After the lead checks a target, verify the operation, result commit, repository, destination branch and current tip. Only you can authorize the operation. Authorization does not run it. You can revoke it before use. If the target changes, review a fresh check.

For a new branch, **Authorize once** allows one attempt to create that branch on the existing origin, only while the branch is absent. Even a failed attempt needs a fresh check and authorization before retrying.

TeamLead cannot authorize an operation if it cannot verify a self-hosted SSH origin. Pull requests from superseded attempts are unsupported. Check the current worker and commit before approving a merge.

## Stop or resume work

Choose **Stop** in the lead thread to stop that team. Other teams keep running.

**Halt** holds the whole team, and **Take control** holds one worker so a person can work in its thread directly. While a hold is in force, the lead's messages and answers, scheduled prompts and other agent work wait in the queue, and a person's own messages and answers still go through. **Resume** and **Release control** let the held work continue in the order it was queued. Held work that newer work replaced does not start.

An answer the lead gave to a worker's question before a hold waits through the hold, also across a server restart, and is sent once after **Resume** or **Release control**. A question that can only be answered by message then gets the lead's answer as the worker's next turn once the worker is idle. If a person answers the question during the hold, the person's answer is sent instead. When the lead's answer is not sent, for example because the question was answered or dismissed, the lead is told. The lead's answer to a question always starts the worker's next turn and cannot be promoted to steer a running turn.

A question counts as answered only once the worker's provider accepts an answer, whether the lead or a person gave it. While an answer is on its way to the worker, the question stays open and another answer to it is refused. If the provider does not accept the answer, the question stays open and can be answered again.

A hold or Stop takes effect when it is recorded, and nothing new is handed to an agent's provider after that. A message, answer or turn start that the provider was already receiving at that moment can still arrive, and then it is recorded as delivered. After a Stop of the lead, its answers and new instructions to its workers are refused and server notices to the lead wait in its queue, until a person sends the lead a message or resumes a halted team.

If the lead crashes, workers running separately keep going and notify the lead when they finish. If a worker shared the provider process that crashed, its current turn fails. Its worktree, commits and conversation stay available. For a task in an approved plan, expand the failed task under **Team** and choose **Retry**. A new worker starts in a separate thread and worktree from the approved starting commit. Use **History** to inspect the previous attempt. For older delegations without an approved plan, the lead can resume work in the original worker thread.
