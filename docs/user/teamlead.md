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

If the lead crashes, workers running separately keep going and notify the lead when they finish. If a worker shared the provider process that crashed, its current turn fails. Its worktree, commits and conversation stay available. For a task in an approved plan, expand the failed task under **Team** and choose **Retry**. A new worker starts in a separate thread and worktree from the approved starting commit. Use **History** to inspect the previous attempt. For older delegations without an approved plan, the lead can resume work in the original worker thread.
