import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { hashSource } from "generaltranslation/id";

import { fork, protectedLine, upstream } from "./transform.ts";

const encodeMessage = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

class UnknownMessageHash extends Schema.TaggedError<UnknownMessageHash>()("UnknownMessageHash", {
  file: Schema.String,
  key: Schema.String,
}) {
  override get message() {
    return `Cannot reproduce GT key ${this.key} in ${this.file}. Check the message context before regenerating translations.`;
  }
}

type Content = Parameters<typeof hashSource>[0]["source"];

// GT removes translations under old hashes on regeneration. Infer the format from
// the existing key so identical text in <T> and msg retains distinct translations.
export const catalogKeys = Effect.fn("rebrand.catalogKeys")(function* (
  file: string,
  reverse: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const keys = new Map<string, string | null>();
  if (!(yield* fs.exists(file))) return keys;
  const entries = yield* decode(yield* fs.readFileString(file));
  for (const [key, source] of Object.entries(entries)) {
    const json = yield* encodeMessage(source);
    if (!json.includes(upstream) && !json.includes(fork)) continue;
    if (protectedLine.test(json)) {
      // Leave factual references intact in every locale, even where the wording differs.
      keys.set(key, null);
      continue;
    }
    const format = (["MESSAGE_TREE", "JSX"] as const).find(
      (dataFormat) => hashSource({ source: source as Content, dataFormat }) === key,
    );
    if (!format) return yield* new UnknownMessageHash({ file, key });
    const other = hashSource({
      source: (yield* decodeMessage(
        json.includes(upstream) ? json.replaceAll(upstream, fork) : json.replaceAll(fork, upstream),
      )) as Content,
      dataFormat: format,
    });
    if (json.includes(upstream) !== reverse) keys.set(key, other);
    else keys.set(other, key);
  }
  return keys;
});
