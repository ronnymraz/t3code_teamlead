import { useAtom, useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type TeamleadQuestion } from "@t3tools/contracts";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";
import { useGT, useMessages, msg } from "gt-react";
import { useState } from "react";
import { useComposerDraftStore } from "~/composerDraftStore";
import {
  questionAttachmentDraftId,
  usePendingUserInputAnswers,
  useQuestionAttachmentPreparation,
} from "~/questionAttachments";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

const answerDrafts = Atom.family((_request: string) =>
  Atom.make<{ drafts: Record<string, PendingUserInputDraftAnswer>; saving: boolean }>({
    drafts: {},
    saving: false,
  }).pipe(Atom.keepAlive),
);

export function TeamleadQuestionForm({
  question,
  disabled,
}: {
  question: TeamleadQuestion;
  disabled: boolean;
}) {
  const gt = useGT();
  const { child, requestId } = question;
  const { environmentId, threadId } = child;
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(child));
  const live = useAtomValue(
    environmentThreadDetails.stateAtom(child),
    (state) =>
      state.status === "live" &&
      state.data._tag === "Some" &&
      state.data.value.turnItems.findLast(
        (item) => item.type === "user_input_request" && item.requestId === requestId,
      )?.runId === question.runId,
  );
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const m = useMessages();
  const [error, setError] = useState<string | null>(null);
  const [{ drafts, saving }, setAnswer] = useAtom(
    answerDrafts(JSON.stringify([environmentId, threadId, question.runId, requestId])),
  );
  const edit = (id: string, answer: PendingUserInputDraftAnswer) =>
    setAnswer((current) =>
      current.saving
        ? current
        : {
            ...current,
            drafts: { ...current.drafts, [id]: answer },
          },
    );
  const prompt = pending?.userInputs.find((p) => p.requestId === requestId);
  // An answer already being composed in the worker may include citations or files.
  const key = userInputDraftKey(environmentId, threadId, requestId);
  const edited = usePendingUserInputAnswers((state) => !!state[key]);
  const targets = prompt?.questions.map((q) =>
    questionAttachmentDraftId(environmentId, threadId, requestId, q.id),
  );
  const occupied = useComposerDraftStore((state) =>
    targets?.some((id) => !!state.draftsByThreadKey[id]),
  );
  const preparing = useQuestionAttachmentPreparation((state) =>
    targets?.some((id) => !!state.counts[id]),
  );
  if (
    !live ||
    !prompt ||
    prompt.responseCapability === "not_resumable" ||
    edited ||
    occupied ||
    preparing
  )
    return null;
  const values = seedUserInputDraftAnswers(prompt.questions, drafts);
  const answers = buildPendingUserInputAnswers(prompt.questions, values);
  const locked = saving || disabled || !allowed;
  return (
    <div className="w-full space-y-2">
      {prompt.questions.map((q) => {
        const draft = values[q.id];
        return (
          <fieldset key={q.id} disabled={locked} className="min-w-0 space-y-1">
            <legend className="whitespace-pre-wrap">{q.question}</legend>
            <div className="flex flex-wrap gap-1">
              {q.options.map((option) => {
                const value = option.value ?? option.label;
                const selected = isPendingUserInputOptionSelected(q, draft, value);
                return (
                  <Button
                    key={value}
                    size="xs-multiline"
                    variant={selected ? "default" : "outline"}
                    aria-pressed={selected}
                    onClick={() =>
                      edit(q.id, togglePendingUserInputOptionSelection(q, draft, value))
                    }
                  >
                    {option.label}
                    {option.description && <> · {option.description}</>}
                  </Button>
                );
              })}
            </div>
            {q.allowCustomAnswer !== false && (
              <Textarea
                size="sm"
                rows={2}
                aria-label={q.question}
                value={draft?.customAnswer ?? ""}
                onChange={(e) =>
                  edit(q.id, setPendingUserInputCustomAnswer(q, draft, e.target.value))
                }
              />
            )}
          </fieldset>
        );
      })}
      <Button
        size="xs-multiline"
        disabled={locked || !answers}
        onClick={async () => {
          if (!answers || locked) return;
          setAnswer({ drafts, saving: true });
          setError(null);
          const result = await respond({ environmentId, input: { threadId, requestId, answers } });
          if (result._tag === "Success") {
            setAnswer({ drafts: {}, saving: true });
          } else {
            setAnswer({ drafts, saving: false });
            if (!isAtomCommandInterrupted(result)) {
              setError(
                thrownErrorMessage(squashAtomCommandFailure(result), m) ??
                  m(msg("Failed to submit user input.")),
              );
            }
          }
        }}
      >{gt`Answer question`}</Button>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
