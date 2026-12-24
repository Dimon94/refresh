import type { UpstreamBaseline } from "@t3tools/contracts/plugins";

export interface UpstreamBaselineSummary {
  readonly totalModified: number;
  readonly brandOnly: number;
  readonly behavior: number;
  readonly maxBehaviorPatches?: number;
}

export type VerifyUpstreamBaselineResult =
  | { readonly ok: true; readonly summary: UpstreamBaselineSummary }
  | {
      readonly ok: false;
      readonly summary: UpstreamBaselineSummary;
      readonly unregistered: ReadonlyArray<string>;
      readonly missingExitCondition: ReadonlyArray<string>;
      readonly stale: ReadonlyArray<string>;
      readonly behaviorBudgetExceeded: boolean;
    };

const BRAND_PATCH_ID_PREFIX = "refresh-brand-";

export function verifyUpstreamBaseline(
  baseline: UpstreamBaseline & { readonly maxBehaviorPatches?: number },
  modifiedUpstreamPaths: ReadonlyArray<string>,
): VerifyUpstreamBaselineResult {
  const paths = [...new Set(modifiedUpstreamPaths)];
  const modifiedSet = new Set(paths);
  const patchIdsByPath = new Map<string, Array<string>>();
  const withoutExitCondition = new Set<string>();
  const staleSet = new Set<string>();

  for (const patch of baseline.patches) {
    if (!modifiedSet.has(patch.upstreamPath)) {
      staleSet.add(patch.upstreamPath);
      continue;
    }
    const ids = patchIdsByPath.get(patch.upstreamPath) ?? [];
    ids.push(patch.id);
    patchIdsByPath.set(patch.upstreamPath, ids);
    if (!patch.exitCondition?.trim()) {
      withoutExitCondition.add(patch.upstreamPath);
    }
  }

  const unregistered = paths.filter((path) => !patchIdsByPath.has(path));
  const missingExitCondition = paths.filter((path) => withoutExitCondition.has(path));
  const stale = [...staleSet].toSorted();

  let brandOnly = 0;
  let behavior = 0;
  for (const path of paths) {
    const ids = patchIdsByPath.get(path);
    if (ids && ids.every((id) => id.startsWith(BRAND_PATCH_ID_PREFIX))) {
      brandOnly += 1;
    } else {
      behavior += 1;
    }
  }

  const summary: UpstreamBaselineSummary = {
    totalModified: paths.length,
    brandOnly,
    behavior,
    ...(baseline.maxBehaviorPatches === undefined
      ? {}
      : { maxBehaviorPatches: baseline.maxBehaviorPatches }),
  };
  const behaviorBudgetExceeded =
    baseline.maxBehaviorPatches !== undefined && behavior > baseline.maxBehaviorPatches;

  return unregistered.length === 0 &&
    missingExitCondition.length === 0 &&
    stale.length === 0 &&
    !behaviorBudgetExceeded
    ? { ok: true, summary }
    : {
        ok: false,
        summary,
        unregistered,
        missingExitCondition,
        stale,
        behaviorBudgetExceeded,
      };
}
