import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { describe, expect, it } from "vite-plus/test";

import { buildHunkPatch, canShowHunkActions, hunkActionAnchor } from "./diffHunkPatch";

const MULTI_HUNK_PATCH = [
  "diff --git a/src/example.ts b/src/example.ts",
  "--- a/src/example.ts",
  "+++ b/src/example.ts",
  "@@ -1,4 +1,4 @@",
  "-const a = 1;",
  "+const a = 2;",
  " const b = 2;",
  " const c = 3;",
  " const d = 4;",
  "@@ -10,4 +10,5 @@",
  " const j = 10;",
  " const k = 11;",
  " const l = 12;",
  "+const m = 13;",
  " const n = 14;",
  "",
].join("\n");

describe("diffHunkPatch", () => {
  it("builds isolated single-hunk unified patches for multi-hunk files", () => {
    const fileDiff = parsePatchFiles(MULTI_HUNK_PATCH)[0]!.files[0]!;
    expect(canShowHunkActions(fileDiff, { isImagePreview: false, truncated: false })).toBe(true);
    expect(canShowHunkActions(fileDiff, { isImagePreview: true, truncated: false })).toBe(false);
    expect(canShowHunkActions(fileDiff, { isImagePreview: false, truncated: true })).toBe(false);

    const firstPatch = buildHunkPatch(fileDiff, 0);
    expect(firstPatch).toBe(
      [
        "diff --git a/src/example.ts b/src/example.ts",
        "--- a/src/example.ts",
        "+++ b/src/example.ts",
        "@@ -1,4 +1,4 @@",
        "-const a = 1;",
        "+const a = 2;",
        " const b = 2;",
        " const c = 3;",
        " const d = 4;",
        "",
      ].join("\n"),
    );

    const secondPatch = buildHunkPatch(fileDiff, 1);
    expect(secondPatch).toBe(
      [
        "diff --git a/src/example.ts b/src/example.ts",
        "--- a/src/example.ts",
        "+++ b/src/example.ts",
        "@@ -10,4 +10,5 @@",
        " const j = 10;",
        " const k = 11;",
        " const l = 12;",
        "+const m = 13;",
        " const n = 14;",
        "",
      ].join("\n"),
    );

    expect(hunkActionAnchor(fileDiff.hunks[0]!)).toEqual({ side: "additions", lineNumber: 1 });
    expect(hunkActionAnchor(fileDiff.hunks[1]!)).toEqual({ side: "additions", lineNumber: 10 });
  });

  it("skips hunk actions for new files and binary/empty diffs", () => {
    const newFilePatch = [
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,1 @@",
      "+hello",
      "",
    ].join("\n");
    const newFileDiff = parsePatchFiles(newFilePatch)[0]!.files[0]!;
    expect(canShowHunkActions(newFileDiff, { isImagePreview: false, truncated: false })).toBe(
      false,
    );
  });
});
