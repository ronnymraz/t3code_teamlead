# Teamlead

Use Teamlead when you want one agent to plan work with you, assign tasks to workers and review their changes. You can follow the whole team from the lead thread.

## Start a team

If your project provides a [worktree setup action in `teamlead.json`](./teamlead-json.md#project-actions-scripts), review and import it in **Settings → Projects → Actions** before starting a team. Automatic setup requires **Full access**.

1. Open a Git project with at least one commit in the desktop or web app. Choose **New Teamlead** beside **New thread** in the sidebar, or search for **New Teamlead** in the command palette.
2. Choose a model that can use T3 tools. Describe your goal, any constraints and how you want the team to check the result. To switch back to an ordinary thread before sending, choose **Remove the Teamlead role**.
3. Review the proposed tasks, workers and starting commit. Ask for changes or confirm the plan in the conversation. The lead waits for confirmation before starting workers.

Each worker gets a separate Git worktree on the lead's machine. Workers start from the commit you confirmed. Uncommitted edits in your checkout stay there. If the starting commit changes, the lead asks you to confirm again.

## Answer questions and review changes

When a worker needs a decision, the lead asks you in chat. Reply there and the lead passes your answer along. You can also open the worker thread and answer the question directly. Other workers can keep going. Handle permission requests in the worker thread yourself.

The lead reviews each worker's changes, commits and test results and flags anything missing. Open the worker links to inspect the work. The lead asks for separate approval before pushing, opening a pull request, merging or removing a worktree.

## Stop or resume work

Choose **Stop** in the lead thread to stop that team. Other teams keep running.

If the lead crashes, workers running separately keep going and notify the lead when they finish. If a worker shared the provider process that crashed, its current turn fails. Its worktree, commits and conversation stay available. The lead reports the failure and resumes the work in the same worker thread.
