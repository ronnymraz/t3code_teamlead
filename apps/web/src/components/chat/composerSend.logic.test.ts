import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  composerDraftContentChanged,
  environmentsReadingEveryThread,
  multipleModelSendBlock,
  serverAcceptsTeamleadRole,
  teamleadDraftSendBlock,
} from "./composerSend.logic";
import { teamleadDraftBannerItem } from "./ComposerTeamleadDraft";

const local = EnvironmentId.make("local");
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "blob:image",
    file: new File(["before"], "a.png", { type: "image/png" }),
  };
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [image],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
  expect(composerDraftContentChanged(draft, { ...draft, images: [{ ...image }] })).toBe(false);
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      images: [{ ...image, file: new File(["after"], "a.png", { type: "image/png" }) }],
    }),
  ).toBe(true);
});

describe("teamleadDraftSendBlock", () => {
  it("keeps a lead draft from a server that would start an ordinary thread, and from several models", () => {
    expect(teamleadDraftSendBlock({ serverSupportsLeads: true, multipleModels: false })).toBeNull();
    expect(teamleadDraftSendBlock({ serverSupportsLeads: false, multipleModels: false })).toBe(
      "server-outdated",
    );
    expect(teamleadDraftSendBlock({ serverSupportsLeads: true, multipleModels: true })).toBe(
      "multiple-models",
    );
  });

  it("treats only a loaded config without leads as a server that would drop the role", () => {
    expect(serverAcceptsTeamleadRole(null)).toBe(true);
    expect(serverAcceptsTeamleadRole({ teamleadLeadThreads: true })).toBe(true);
    expect(serverAcceptsTeamleadRole({})).toBe(false);
  });

  it("explains the lead draft before its first send, with a way to remove the role", () => {
    const onRemove = () => {};
    const banner = (serverSupportsLeads: boolean, isGitRepo: boolean | undefined) =>
      teamleadDraftBannerItem({
        serverSupportsLeads,
        isGitRepo,
        environmentLabel: "Studio",
        onRemove,
      });

    expect(banner(true, true)).toMatchObject({
      variant: "info",
      title: "Sends as a TeamLead lead",
      dismissLabel: "Remove the TeamLead role",
      onDismiss: onRemove,
    });
    expect(banner(true, false)).toMatchObject({
      variant: "warning",
      description:
        "This folder is not a Git repository, so the lead's workers cannot run in separate worktrees.",
    });
    expect(banner(false, true)).toMatchObject({
      variant: "warning",
      title: "This server cannot start a TeamLead lead",
      description:
        "Update TeamLead on Studio to send this as a lead, or remove the TeamLead role to send an ordinary thread.",
      onDismiss: onRemove,
    });
  });
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});

describe("environmentsReadingEveryThread", () => {
  const remote = EnvironmentId.make("remote");
  const remoteThread = threadContextRecord(scopeThreadRef(remote, ThreadId.make("b")), "Remote");
  const readers = (
    threadContexts: ReadonlyArray<typeof localThread>,
    draftEnvironmentId: EnvironmentId,
    linked: ReadonlyArray<EnvironmentId>,
  ) =>
    environmentsReadingEveryThread({
      threadContexts,
      candidateEnvironmentIds: [local, remote],
      draftEnvironmentId,
      linkedEnvironments: new Map(linked.map((id) => [id, id])),
    });

  it("keeps only a machine holding every thread, even when the draft's machine links to it", () => {
    expect(readers([remoteThread], local, [remote])).toEqual([remote]);
  });

  it("counts the draft's machine through its links when the threads are split", () => {
    expect(readers([localThread, remoteThread], local, [remote])).toEqual([local]);
    expect(readers([localThread, remoteThread], local, [])).toEqual([]);
    expect(readers([localThread, remoteThread], remote, [])).toEqual([]);
  });
});
