# Qualify a provider for TeamLead

Run the qualification harness ([`scripts/teamlead-qualify`](../../scripts/teamlead-qualify/qualify.ts)) before TeamLead offers a provider or model as a worker or reviewer, and again after a change to that provider's adapter, its sandbox or TeamLead's worker and review flow. It drives the real app with real models and is not part of CI.

## Prerequisites

- A checkout with dependencies installed (`vp i`).
- The provider under test, the partner and the lead are signed in on this machine. The defaults are Codex `gpt-6-luna` and Claude `claude-haiku-5-5` as partners and Claude `claude-sonnet-5-5` as the lead.
- The cheapest model of the provider under test. The run calls the lead, the provider under test and the partner, and the harness prints all three before it starts.
- A dev port offset that no other dev server on this machine uses.

## Run it

Print the plan and the models it will call first:

```sh
vp run teamlead:qualify --provider opencode --model <cheapest-model> --port-offset 640 --dry-run
```

Then run it with an output directory:

```sh
vp run teamlead:qualify --provider opencode --model <cheapest-model> \
  --port-offset 640 --out ../qualify-opencode
```

The output directory must be new or empty and must not overlap `~/.t3` or `~/.teamlead-app`. It holds the scratch home, the demo repository and its bare origin, `server.log`, `plan.json`, screenshots and the report. `--checks none` runs setup and teardown without sending the lead a message. `--checks C1,C4` runs only those checks. `--keep` leaves the server running after the report until you press Ctrl-C, and prints a pairing link for the app; this includes `--checks none` and a refused plan, but after a setup error the harness stops the server. `--timeout` limits the time the team takes after the plan is approved. The harness judges the remaining checks as soon as every task is accepted, or when no worker, review or question has been active and TeamLead has recorded no change for 2 minutes. When the worker's question is still pending 2 minutes after the harness answers it, C1, C3 and C5 fail with that reason and the run continues with the other checks. The harness approves the plan only when it has exactly the four requested tasks with the printed worker and reviewer models and its model limits list no other provider/model, and every check fails if the plan in force afterwards differs from it.

## Read the report

`report.md` lists each check as PASS, FAIL or SKIP with the reason, followed by its evidence: commands with their exit codes, commit SHAs and screenshot paths. `report.json` holds the same data. The command exits 0 only when no check failed, setup finished, and teardown left no process of the server tree running and no port in use.

| Check | Passes when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1    | The provider's worker asks one question offering exactly 10 and 20, and the harness answers it in the worker thread. The card records the harness's value, the answer is the user's, and TeamLead records the question as resolved for that attempt. The attempt's own result, on the provider's model, is committed after that resolution, carries a Co-Authored-By trailer, exports the chosen limit, passes `node --test` with at least one test and leaves the worktree clean.                                                                                                          |
| C2    | The provider reviews the partner's result, which the partner's model produced, and runs the tests with their own status shown: a test command that ends the command (alone, after `;` or at the end of an `&&` chain) with exit code 0, or a test followed by a command that prints its `$?`, such as `echo EXIT=$?`, showing 0, with no failing tests in the output. It moves no branch or tag while the review runs other than review branches and other tasks' worker branches (judged from the demo repository's reflogs), keeps the reviewed commit checked out and submits a verdict. |
| C3    | The partner reviews C1's result on the partner's model. Its brief holds the question record with the worker's prompt, the card's options in its order, the harness's exact selection answered by the user, and the card's times. The approval of the review gate for exactly that result accepts it.                                                                                                                                                                                                                                                                                        |
| C4    | Stopping the provider's worker during `sleep 120`, on the provider's model, marks the task Interrupted under Needs you, and Retry launches a new attempt on the provider's model: a run checked out at the attempt's start commit, not only a reserved attempt.                                                                                                                                                                                                                                                                                                                             |
| C5    | The readme task, which depends on the history and label tasks, launches on the provider's model after both results are accepted and is built on those accepted results.                                                                                                                                                                                                                                                                                                                                                                                                                     |

## When a check fails

Open the screenshots and `server.log` in the output directory, then rerun with `--keep` to inspect the threads in the app. A run that fails because the lead proposed a different plan or a model ignored its brief says so in the reason; rerun once before you treat it as a provider problem. Record a provider that fails a check as unsupported for that role, with the report attached to its issue.
