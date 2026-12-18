import { assert, describe, it } from "@effect/vitest";

import { checksState, originCheck, originMergeBody, pullReference } from "./originPullRequests.ts";

const run = (status: string, conclusion?: string) =>
  originCheck({ name: `${status}-${conclusion ?? ""}`, status, conclusion });

describe("checksState", () => {
  it("rolls up Origin check runs", () => {
    assert.strictEqual(checksState([]), null);
    assert.strictEqual(
      checksState([run("completed", "success"), run("completed", "skipped")]),
      "passing",
    );
    assert.strictEqual(checksState([run("completed", "success"), run("in_progress")]), "pending");
    assert.strictEqual(
      checksState([run("completed", "success"), run("completed", "cancelled")]),
      "failing",
    );
    assert.strictEqual(
      checksState([run("in_progress"), run("completed", "action_required")]),
      "failing",
    );
  });
});

describe("pullReference", () => {
  it("separates pull request numbers, Origin links, and branches", () => {
    assert.deepStrictEqual(pullReference("42"), { repository: null, number: 42 });
    assert.deepStrictEqual(pullReference(" #42 "), { repository: null, number: 42 });
    assert.deepStrictEqual(pullReference("https://cursor.com/codebase/Acme/Web/pull/7"), {
      repository: "acme/web",
      number: 7,
    });
    for (const branch of ["123/fix", "feature/pull/42", "https://github.com/acme/web/pull/7"])
      assert.deepStrictEqual(pullReference(branch), { repository: null, number: null });
  });
});

describe("originMergeBody", () => {
  const head = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
  // The body ee37b1e sent for every merge.
  const baseBody = (input: { readonly mergeMethod?: "merge" | "squash" }) => ({
    mergeMethod: input.mergeMethod === "squash" ? "squash" : "merge",
  });

  it("sends an ordinary merge exactly as before, even with the head the client saw", () => {
    for (const input of [
      {},
      { mergeMethod: "merge" as const },
      { mergeMethod: "squash" as const, expectedHeadSha: head },
      { mergeMethod: "merge" as const, expectedHeadSha: head, supervised: false },
    ])
      assert.deepStrictEqual(originMergeBody(input), baseBody(input));
  });

  it("asks Origin to merge a supervised pull request only while the head is the reviewed commit", () => {
    assert.deepStrictEqual(
      originMergeBody({ mergeMethod: "squash", expectedHeadSha: head, supervised: true }),
      { mergeMethod: "squash", expectedHeadSha: head },
    );
  });
});
