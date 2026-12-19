import type { AnnotationSide, FileDiffMetadata, Hunk } from "@pierre/diffs";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

function stripSingleLf(line: string): string {
  return line.endsWith("\n") ? line.slice(0, -1) : line;
}

export function canShowHunkActions(
  fileDiff: FileDiffMetadata,
  options: { readonly isImagePreview: boolean; readonly truncated: boolean },
): boolean {
  if (options.isImagePreview || options.truncated) return false;
  if (fileDiff.hunks.length === 0) return false;
  return fileDiff.type === "change" || fileDiff.type === "rename-changed";
}

export function hunkActionAnchor(
  hunk: Hunk,
): { readonly side: AnnotationSide; readonly lineNumber: number } | null {
  if (hunk.additionCount > 0 && hunk.additionStart > 0) {
    return { side: "additions", lineNumber: hunk.additionStart };
  }
  if (hunk.deletionCount > 0 && hunk.deletionStart > 0) {
    return { side: "deletions", lineNumber: hunk.deletionStart };
  }
  return null;
}

export function formatHunkHeader(hunk: Hunk): string {
  return `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@`;
}

export function buildHunkPatch(fileDiff: FileDiffMetadata, hunkIndex: number): string | null {
  const hunk = fileDiff.hunks[hunkIndex];
  if (!hunk || hunk.hunkContent.length === 0) return null;
  const oldPath = fileDiff.prevName ?? fileDiff.name;
  const newPath = fileDiff.name;
  const quotedOld = quoteGitPatchPath(`a/${oldPath}`);
  const quotedNew = quoteGitPatchPath(`b/${newPath}`);

  const lines: string[] = [
    `diff --git ${quotedOld} ${quotedNew}`,
    `--- ${quotedOld}`,
    `+++ ${quotedNew}`,
    formatHunkHeader(hunk),
  ];

  const lastIndex = hunk.hunkContent.length - 1;
  for (let index = 0; index < hunk.hunkContent.length; index += 1) {
    const content = hunk.hunkContent[index]!;
    const isLast = index === lastIndex;
    if (content.type === "context") {
      for (let offset = 0; offset < content.lines; offset += 1) {
        const line =
          fileDiff.deletionLines[content.deletionLineIndex + offset] ??
          fileDiff.additionLines[content.additionLineIndex + offset] ??
          "";
        lines.push(` ${stripSingleLf(line)}`);
      }
      if (isLast && hunk.noEOFCRDeletions && hunk.noEOFCRAdditions) {
        lines.push("\\ No newline at end of file");
      }
      continue;
    }

    for (let offset = 0; offset < content.deletions; offset += 1) {
      const line = fileDiff.deletionLines[content.deletionLineIndex + offset] ?? "";
      lines.push(`-${stripSingleLf(line)}`);
    }
    if (isLast && content.deletions > 0 && hunk.noEOFCRDeletions) {
      lines.push("\\ No newline at end of file");
    }

    for (let offset = 0; offset < content.additions; offset += 1) {
      const line = fileDiff.additionLines[content.additionLineIndex + offset] ?? "";
      lines.push(`+${stripSingleLf(line)}`);
    }
    if (isLast && content.additions > 0 && hunk.noEOFCRAdditions) {
      lines.push("\\ No newline at end of file");
    }
  }

  return `${lines.join("\n")}\n`;
}
