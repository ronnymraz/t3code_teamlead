import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import type { PullRequestStack, ProjectId, TeamleadError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * What the host showed after a write that returned: the reviewed head merged, a merge it accepted
 * and finishes later, or neither.
 */
export type LandingConfirmation =
  | { readonly state: "landed" }
  | { readonly state: "submitted" }
  | { readonly state: "unconfirmed"; readonly detail: string };

/**
 * How a supervised write's success is read: what the host's reply shows by itself, recorded as soon
 * as the write returns, and a read after the reply that can show more. That read may fail with a
 * refusal or be cancelled; cancelling it keeps the first record.
 */
export interface LandingConfirmations<A, E, R> {
  readonly replied: (value: A) => LandingConfirmation;
  readonly refresh?: (value: A) => Effect.Effect<LandingConfirmation, E, R>;
}

/**
 * Runs the write of a supervised landing. TeamLead claims the landing right before the write and
 * records its outcome from how the write ended: a write that returned lands unless `confirmation`
 * reads the host's reply otherwise.
 */
export type LandingWrite = <A, E, R>(
  write: Effect.Effect<A, E, R>,
  confirmation?: LandingConfirmations<A, E, R>,
) => Effect.Effect<A, E | TeamleadError, R>;

export type PushGuard = (
  cwd: string,
  remote: string | undefined,
  ref: string | undefined,
  opening?: { base: string; crossRepository: boolean },
) => Effect.Effect<
  | {
      url: string;
      sha: string;
      tip: string | null;
      land?: LandingWrite;
    }
  | undefined,
  TeamleadError
>;

export type MergeGuard = (input: {
  projectId: ProjectId;
  host: string;
  repository: string;
  number: number;
  unattended: boolean;
  /** Why this host cannot tie the requested merge to the reviewed head, if it cannot. */
  unpinned?: string | undefined;
  read: Effect.Effect<
    {
      headSha?: string | null | undefined;
      headBranch: string;
      passing?: boolean;
      recheck?: Effect.Effect<ProviderChangeRequestDetail, TeamleadError>;
      confirmPassing?: Effect.Effect<boolean, TeamleadError>;
      headRepositoryNameWithOwner?: string | null | undefined;
      layerSource?: (number: number) => Effect.Effect<string | null | undefined, TeamleadError>;
      baseBranch: string;
      layers?: PullRequestStack["layers"] | undefined;
    },
    TeamleadError
  >;
}) => Effect.Effect<{ sha: string; land?: LandingWrite } | undefined, TeamleadError>;

export const beforePush = Context.Reference<PushGuard | undefined>("t3/teamlead/beforePush", {
  defaultValue: () => undefined,
});
export const beforeMerge = Context.Reference<MergeGuard | undefined>("t3/teamlead/beforeMerge", {
  defaultValue: () => undefined,
});
