# TeamLead

Use TeamLead when you want one agent to plan work with you, assign tasks to workers and review their changes. You can follow the whole team from the lead thread.

## Start a team

If your project provides a [worktree setup action in `teamlead.json`](./teamlead-json.md#project-actions-scripts), review and import it in **Settings → Projects → Actions** before starting a team. Automatic setup requires **Full access**.

1. Open a Git project with at least one commit in the desktop or web app. Choose **New TeamLead** beside **New thread** in the sidebar, or search for **New TeamLead** in the command palette.
2. Choose a model that can use orchestration tools. Describe your goal, any constraints and how you want the team to check the result. To switch back to an ordinary thread before sending, choose **Remove the TeamLead role**.
3. Choose **TeamLead** in the thread header. Review the objective, starting commit, tasks, dependencies and parallelism. Check the allowed workers and reviewers, how independent reviews must be, and the limits on tasks and corrections. Ask for changes in chat or choose **Approve and start** in the panel.

Within those limits, the lead can add, split, reorder, reassign, cancel or restore tasks. Cancelled tasks still count toward the task limit. A change to the objective, starting commit, parallelism or limits needs your approval. Work continues under the current plan while you review the proposal. Choose **Decline** to keep the current plan.

Each worker gets a separate Git worktree on the lead's machine. A task without dependencies starts from the commit you confirmed. A task with dependencies starts from that commit with the accepted results of its dependencies merged in, in the order the plan lists them. Uncommitted edits in your checkout stay there. If the starting commit changes, the lead asks you to confirm again.

## Answer questions and review changes

Open **Needs you** in the TeamLead panel to find blocked workers. For a question that doesn’t block work, expand the task under **Team**. Choose **Reserve for me** to keep the lead from answering. Reserved questions appear under **Needs you**, where you can choose **Answer in thread** or **Release to lead**. Permission requests always open in the worker thread.

Inspect the finished worker’s commit and checks. If no reviewer is assigned, choose **Request changes** or **Approve review**. **Accept result** confirms that exact commit and lets dependent tasks start. A dependent task's result can be approved and accepted only while it still contains the results of its dependencies.

### When dependencies conflict

If the accepted results of a task's dependencies change the same files in different ways, the task does not start and **Needs you** shows **Prerequisites conflict** with up to 20 of the conflicting files. The held task does not use a worker slot, so other tasks keep running. Conflicting results are not merged automatically, and the task does not fall back to the commit you confirmed. The lead is asked to add a task with a reviewer that merges the conflicting results and to add that task to the held task's dependencies, or to report the conflict to you. Once that task's result is accepted, the held task starts from a commit that contains it.

If a dependency's accepted result changes after a dependent task started, the dependent task's acceptance and landing authorization are withdrawn. **Needs you** lists the changed dependency's review until its new result is accepted, and then shows **Prerequisites changed** for the dependent task. While the task's prerequisites conflict, **Needs you** shows **Prerequisites conflict** instead, and a task that reached its correction limit shows only the limit. Choose **Retry** to start the task again from the current results.

### When a reviewer is assigned

Only the assigned reviewer can approve a result while the review gate is in place. By default, the reviewer uses a different provider. Check the plan before approving a weaker requirement, such as a different model from the same provider or the same model. With automatic acceptance on, approval also accepts the commit. Otherwise, choose **Accept result** after approval.

To remove the requirement for this result, expand the task and choose **Revoke review**. Once the reviewer stops, you can choose **Accept without independent review**. To get a fresh review instead, choose **Assign reviewer**, select a reviewer and choose **Approve and assign**. Both options are also available when review is blocked.

## What the lead is asked to decide

TeamLead starts workers and reviewers, records review verdicts and starts tasks whose dependencies are accepted without a turn from the lead. The lead is sent a message only for a decision: a failed attempt or a rejected result within the correction limits, a reached limit, a result with no reviewer assigned, a held task or a dependency that changed after a task started. Each decision reaches the lead once. Each rejection of a result is its own decision, including a rejection of a newer commit and a rejection that follows an approval of the same commit. The message lists the decisions that are open when it is sent, so decisions that arrive while it waits are sent together. The message waits in the lead's queue behind your own messages and while the queue is paused after a server restart. A decision is not sent while the team is halted, while you control the task or while the lead is in plan mode, and a message already in the queue stays there until that ends. If the decision is still open then, it is sent. Decisions about other tasks are still sent while you control one task. A decision counts as sent once the lead's provider has received the message and kept it. After you stop the lead, the message waits until you send the lead a message. After the lead's last turn failed or was cut by a server restart, it waits until you send the lead a message or resume the lead. This includes a message that a restart cut or that the provider refused or dropped. While the message waits with a decision the lead has not received, **Needs you** shows that the lead's decisions are held and what releases them: a message after a Stop, otherwise a message or Resume. While it waits for plan mode to end, **Needs you** shows that the decisions wait until you leave plan mode. A message that waits only for a task you control shows no hold. If the server stops while the provider is receiving the message, the decision can be sent once more after you resume the lead. That second message lists the TeamLead actions the lead recorded since the first was sent. A review with the same verdict, commit and summary as the recorded review changes nothing and adds no history entry. Plan edits are applied each time the lead sends them, so a repeated edit can add a plan version. Until the lead acts, the decision is also listed under **Needs you**.

When the lead marks a result's review as pending, **Needs you** lists the result under **Review** for you, and the lead is not sent the result again.

A cancelled attempt, or an implementation attempt that finished without a new commit, is listed under **Needs you** as **Stopped** or **Finished without a commit**. The lead is not asked about it. If the task has a reviewer assigned, an implementation attempt without a new commit goes to the reviewer instead. Expand the task and choose **Retry** to start it again.

## Authorize a Git operation

After the lead checks a target, verify the operation, result commit, repository, destination branch and current tip. Only you can authorize the operation. Authorization does not run it. You can revoke it before use. If the target changes, review a fresh check.

For a new branch, **Authorize once** allows one attempt to create that branch on the existing origin, only while the branch is absent. Even a failed attempt needs a fresh check and authorization before retrying.

TeamLead cannot authorize an operation if it cannot verify a self-hosted SSH origin. Pull requests from superseded attempts are unsupported. Check the current worker and commit before approving a merge.

## Stop or resume work

Choose **Stop** in the lead thread to stop that team. Other teams keep running.

**Halt** holds the whole team, and **Take control** holds one worker so a person can work in its thread directly. While a hold is in force, the lead's messages, scheduled prompts and other agent work wait in the queue, and a person's own messages and answers still go through. **Resume** and **Release control** let the held work continue in the order it was queued. Held work that newer work replaced does not start.

If the lead answered a worker's question and the answer has not reached the worker when **Halt** or **Take control** holds that worker, the answer is not sent and the lead is told. The question stays open for the person during the hold, and the lead's new answers to it are refused until **Resume** or **Release control**. After that, the lead or a person can answer it again. The lead's answer to a question always starts the worker's next turn and cannot be promoted to steer a running turn.

A question counts as answered only once the worker's provider accepts an answer, whether the lead or a person gave it. While an answer is on its way to the worker, the question stays open and another answer to it is refused. If the provider does not accept the answer, the question stays open and can be answered again.

A hold or Stop takes effect when it is recorded, and nothing new is handed to an agent's provider after that. A message, answer or turn start that the provider was already receiving at that moment can still arrive, and then it is recorded as delivered. After a Stop of the lead, its answers and new instructions to its workers are refused and server notices to the lead wait in its queue, until a person sends the lead a message or resumes a halted team.

If the lead crashes, workers running separately keep going. If a worker shared the provider process that crashed, its current turn fails. Its worktree, commits and conversation stay available. For a task in an approved plan, expand the failed task under **Team** and choose **Retry**. A retry starts a new thread and worktree from the task's starting commit. If the failed attempt was correcting a rejected result, the retry starts from the rejected commit instead, even if the correction failed during setup. It keeps the review findings and notes unless you replace the notes. Use **History** to inspect the previous attempt. For older delegations without an approved plan, the lead can resume work in the original worker thread.

For a rejected result, add any notes and choose **Request correction**. The new worker starts from the rejected commit with the task brief, review findings and prior notes. If the results of the task's dependencies changed since then, or the rejected commit no longer contains them, the new worker starts from the current results of its dependencies instead, with the same findings and notes. Once the new worker starts, TeamLead stops the previous worker and keeps its branch and worktree. You can still open its thread in **History**. If a reviewer was assigned, the corrected result gets a fresh review.

The lead can retry failures and correct rejections independently for each task. With one correction cycle, the lead can retry one failure and correct one rejection. A second failure or a second rejection shows **Correction limit reached** under **Needs you**. You can still retry or request a correction yourself.
