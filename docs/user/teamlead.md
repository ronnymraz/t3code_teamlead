# TeamLead

Use TeamLead when you want one agent to plan work with you, assign tasks to workers and review their changes. You can follow the whole team from the lead thread.

## Start a team

If your project provides a [worktree setup action in `teamlead.json`](./teamlead-json.md#project-actions-scripts), review and import it in **Settings → Projects → Actions** before starting a team. Automatic setup requires **Full access**.

1. Open a Git project with at least one commit in the desktop or web app. Choose **New TeamLead** beside **New thread** in the sidebar, or search for **New TeamLead** in the command palette.
2. Choose a model that can use orchestration tools. Describe your goal, any constraints and how you want the team to check the result. To switch back to an ordinary thread before sending, choose **Remove the TeamLead role**.
3. Choose **TeamLead** in the thread header. Review the objective, starting commit, tasks, dependencies and parallelism. Check the allowed workers and reviewers, how independent reviews must be, and the limits on tasks and corrections. Ask for changes in chat or choose **Approve and start** in the panel.

Within those limits, the lead can add, split, reorder, reassign, cancel or restore tasks. Cancelled tasks still count toward the task limit. A change to the objective, starting commit, parallelism or limits needs your approval. Work continues under the current plan while you review the proposal. Choose **Decline** to keep the current plan.

Each worker gets a separate Git worktree on the lead's machine. A task without dependencies starts from the commit you confirmed. A task with dependencies starts from that commit with the accepted results of its dependencies merged in, in the order the plan lists them. Uncommitted edits in your checkout stay there. If the starting commit changes, the lead asks you to confirm again. Worker and reviewer checkouts and TeamLead's checks read commits as Git stores them, without replacement refs (`git replace`) and without fsmonitor. TeamLead uses the repository's own Git configuration, including filters such as Git LFS, hooks and attributes, and does not detect deliberate changes to Git's internal data. Right before a worker's or reviewer's agent starts, including after the team was stopped and resumed, TeamLead checks that its worktree still matches its starting commit, including every tracked file. If a tracked file was changed or a commit was made there, for example by the worktree setup action, the worker or reviewer fails without starting its agent.

## Answer questions and review changes

Open **Needs you** in the TeamLead panel to find blocked workers. For a question that doesn’t block work, expand the task under **Team**. Choose **Reserve for me** to keep the lead from answering. Reserved questions appear under **Needs you**, where you can choose **Answer in thread** or **Release to lead**. Permission requests always open in the worker thread.

Inspect the finished worker’s commit and checks. If no reviewer is assigned, choose **Request changes** or **Approve review**. **Accept result** confirms that exact commit and lets dependent tasks start. A task's result can be approved and accepted only while it was built on the current accepted results of the task's dependencies and still contains them. Adding or removing a dependency also counts as a change. Each of those results, and each result they were built on, must also be checked out in its worker's worktree at the accepted commit with no uncommitted changes. TeamLead checks this as the last step before it records an approval or acceptance, and refuses if anything changed. A dependent task or a review starts only after the same check passes. While a worktree is missing, for example because it was moved or removed, approval, acceptance and new dependent work wait, and acceptances already given are kept. A result whose worktree had uncommitted changes when its worker finished is not used by dependent tasks until those changes are removed. A new commit or uncommitted changes in the worktree of an accepted result withdraw its acceptance.

### When dependencies conflict

If Git cannot combine the accepted results of a task's dependencies cleanly, the task does not start and **Needs you** shows **Prerequisites conflict** with up to 20 of the conflicting files. The held task does not use a worker slot, so other tasks keep running. Conflicting results are not merged automatically, and the task does not fall back to the commit you confirmed. Ask the lead to add a task with a reviewer that depends on one of the conflicting tasks and merges the result of the other, and to add that task to the held task's dependencies. A task that depends on both conflicting tasks is held too. Once the resolution is accepted, the held task starts from a commit that contains it. A held task is also checked again when you approve a plan with a new starting commit. A task with one dependency is held the same way when that dependency's result conflicts with a new starting commit. Approve a plan with a starting commit the result applies to, or ask the lead to add a task that redoes the work from the new starting commit and to make the held task depend on it instead.

In a shallow clone, the history a dependent task needs can be missing, and the task is held with a note that its history is incomplete. Fetch the full history, for example with `git fetch --unshallow`, then expand the task and choose **Check again**. TeamLead does not fetch history itself.

If a dependency's accepted result changes after a dependent task started, or the task's dependencies are edited, the task's acceptance, review approval and landing authorization are withdrawn. A worker or reviewer that has not started yet, for example because the team was stopped, does not start. One that already started keeps running, but its result cannot be approved or accepted. Once its attempt has ended, **Needs you** shows **Prerequisites changed**. Choose **Retry** to start the task again from the current results. A dependent task that started before TeamLead recorded the results it was built on is treated the same way when the server starts.

### When a reviewer is assigned

Only the assigned reviewer can approve a result while the review gate is in place. By default, the reviewer uses a different provider. Check the plan before approving a weaker requirement, such as a different model from the same provider or the same model. With automatic acceptance on, approval also accepts the commit. Otherwise, choose **Accept result** after approval.

To remove the requirement for this result, expand the task and choose **Revoke review**. Once the reviewer stops, you can choose **Accept without independent review**. To get a fresh review instead, choose **Assign reviewer**, select a reviewer and choose **Approve and assign**. Both options are also available when review is blocked.

## Authorize a Git operation

After the lead checks a target, verify the operation, result commit, repository, destination branch and current tip. As its last step, each check, authorization and use reads the destination's current tip, from origin for a push or a merge, then confirms that the result's worktree has not moved and that the results the commit was built on are still accepted, unchanged and without uncommitted changes in their worktrees. It refuses if any of them changed. Only you can authorize the operation. Authorization does not run it. You can revoke it before use. If the target changes, review a fresh check.

For a new branch, **Authorize once** allows one attempt to create that branch on the existing origin, only while the branch is absent. Even a failed attempt needs a fresh check and authorization before retrying.

TeamLead cannot authorize an operation if it cannot verify a self-hosted SSH origin. Pull requests from superseded attempts are unsupported. Check the current worker and commit before approving a merge. TeamLead merges a pull request only by a method that the host limits to the reviewed commit, so it does not merge on Bitbucket or Azure DevOps or by GitLab's rebase method; land those results with an authorized push instead.

## Stop or resume work

Choose **Stop** in the lead thread to stop that team. Other teams keep running.

If the lead crashes, workers running separately keep going and notify the lead when they finish. If a worker shared the provider process that crashed, its current turn fails. Its worktree, commits and conversation stay available. For a task in an approved plan, expand the failed task under **Team** and choose **Retry**. A retry starts a new thread and worktree from the task's starting commit. If the failed attempt was correcting a rejected result, the retry starts from the rejected commit instead, even if the correction failed during setup, as long as the task's dependencies and their accepted results are unchanged. It keeps the review findings and notes unless you replace the notes. For older delegations without an approved plan, the lead can resume work in the original worker thread.

For a rejected result, add any notes and choose **Request correction**. The new worker starts from the rejected commit with the task brief, review findings and prior notes. If the task's dependencies or their accepted results changed since then, or the rejected commit no longer contains them, the new worker starts from the current results of its dependencies instead, or from the commit you confirmed if the task no longer has dependencies, with the same findings and notes. Once the new worker starts, TeamLead stops the previous worker and keeps its branch and worktree. You can still open its thread in **History**. If a reviewer was assigned, the corrected result gets a fresh review.

The lead can retry failures and correct rejections independently for each task. With one correction cycle, the lead can retry one failure and correct one rejection. A second failure or a second rejection shows **Correction limit reached** under **Needs you**. You can still retry or request a correction yourself.
