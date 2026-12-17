# TeamLead

Use TeamLead when you want one agent to plan work with you, assign tasks to workers and review their changes. You can follow the whole team from the lead thread.

## Start a team

If your project provides a [worktree setup action in `teamlead.json`](./teamlead-json.md#project-actions-scripts), review and import it in **Settings → Projects → Actions** before starting a team. Automatic setup requires **Full access**.

1. Open a Git project with at least one commit in the desktop or web app. Choose **New TeamLead** beside **New thread** in the sidebar, or search for **New TeamLead** in the command palette.
2. Choose a model that can use orchestration tools. Describe your goal, any constraints and how you want the team to check the result. To switch back to an ordinary thread before sending, choose **Remove the TeamLead role**.
3. Choose **TeamLead** in the thread header. Review the objective, starting commit, tasks, dependencies and parallelism. Check the allowed workers and reviewers, how independent reviews must be, and the limits on tasks and corrections. Ask for changes in chat or choose **Approve and start** in the panel.

Within those limits, the lead can add, split, reorder, reassign, cancel or restore tasks. Cancelled tasks still count toward the task limit. A change to the objective, starting commit, parallelism or limits needs your approval. Work continues under the current plan while you review the proposal. Choose **Decline** to keep the current plan.

Each worker gets a separate Git worktree on the lead's machine. Workers start from the commit you confirmed. Uncommitted edits in your checkout stay there. If the starting commit changes, the lead asks you to confirm again.

## Answer questions and review changes

Open **Needs you** in the TeamLead panel to find blocked workers. For a question that doesn’t block work, expand the task under **Team**. Choose **Reserve for me** to keep the lead from answering. Reserved questions appear under **Needs you**, where you can choose **Answer in thread** or **Release to lead**. Permission requests always open in the worker thread.

Inspect the finished worker’s commit and checks. If no reviewer is assigned, choose **Request changes** or **Approve review**. **Accept result** confirms that exact commit and lets dependent tasks start.

### When a reviewer is assigned

Only the assigned reviewer can approve a result while the review gate is in place. By default, the reviewer uses a different provider. Check the plan before approving a weaker requirement, such as a different model from the same provider or the same model. With automatic acceptance on, approval also accepts the commit. Otherwise, choose **Accept result** after approval.

To remove the requirement for this result, expand the task and choose **Revoke review**. Once the reviewer stops, you can choose **Accept without independent review**. To get a fresh review instead, choose **Assign reviewer**, select a reviewer and choose **Approve and assign**. Both options are also available when review is blocked.

## Authorize a Git operation

After the lead checks a target, verify the operation, result commit, repository, destination branch and current tip. Only you can authorize the operation. Authorization does not run it. You can revoke it before use. If the target changes, review a fresh check.

For a new branch, **Authorize once** allows one attempt to create that branch on the existing origin, only while the branch is absent. Even a failed attempt needs a fresh check and authorization before retrying.

TeamLead cannot authorize an operation if it cannot verify a self-hosted SSH origin. Pull requests from superseded attempts are unsupported. Check the current worker and commit before approving a merge.

## Stop or resume work

Choose **Stop** in the lead thread to stop that team. Other teams keep running.

If the lead crashes, workers running separately keep going and notify the lead when they finish. If a worker shared the provider process that crashed, its current turn fails. Its worktree, commits and conversation stay available. For a task in an approved plan, expand the failed task under **Team** and choose **Retry**. A retry starts a new thread and worktree from the approved starting commit. If the failed attempt was correcting a rejected result, the retry starts from the rejected commit instead, even if the correction failed during setup. It keeps the review findings and notes unless you replace the notes. For older delegations without an approved plan, the lead can resume work in the original worker thread.

For a rejected result, add any notes and choose **Request correction**. The new worker starts from the rejected commit with the task brief, review findings and prior notes. Once the new worker starts, TeamLead stops the previous worker and keeps its branch and worktree. You can still open its thread in **History**. If a reviewer was assigned, the corrected result gets a fresh review.

The lead can retry failures and correct rejections independently for each task. With one correction cycle, the lead can retry one failure and correct one rejection. A second failure or a second rejection shows **Correction limit reached** under **Needs you**. You can still retry or request a correction yourself.
