import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class InvalidPreviewBaseVersionError extends Schema.TaggedError<InvalidPreviewBaseVersionError>()(
  "InvalidPreviewBaseVersionError",
  { version: Schema.String },
) {
  override get message(): string {
    return `Invalid desktop package version '${this.version}'.`;
  }
}

/** A local preview sorts after the release it was built from: the next patch, as a prerelease. */
export const resolvePreviewVersion = (sourceVersion: string, date: string, timestamp: number) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(sourceVersion.replace(/[-+].*$/, ""));
  if (!match) {
    return Effect.fail(new InvalidPreviewBaseVersionError({ version: sourceVersion }));
  }
  const [, major, minor, patch] = match;
  return Effect.succeed(`${major}.${minor}.${Number(patch) + 1}-preview.${date}.${timestamp}`);
};
