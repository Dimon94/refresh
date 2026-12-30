import { BotFailureClass, type BotGateVerdict } from "@t3tools/contracts/bots";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeFailureClass = Schema.decodeUnknownOption(BotFailureClass);

const QUALITY_REJECTED_PATTERN =
  /\b(?:review_rejected|quality_rejected|gate_blocked)\b|quality\s+reject|review\s+reject|gate:\s*block/i;
const STALLED_PATTERN =
  /\b(?:timed?\s*out|stalled|no_progress|no progress|silent_failure)\b|without a reply|without a report|60-minute limit/i;
const DISPATCH_INVALID_PATTERN =
  /\b(?:invalid|missing|not found|required|schema|validation|cannot delegate|unknown tool|parameter|bad request|unrecognized)\b|must be|provide a /i;
const RUNTIME_FATAL_PATTERN =
  /\b(?:unauthorized|forbidden|permission denied|access denied|credential|api[_ -]?key|auth(?:entication)?|not enabled|deleted|archived|unwritable|circuit breaker|hourly run limit|paused|tripped|revoked|bootstrap exhausted)\b|template\s*缺失|template\s*无效/i;

export function parseBotFailureClass(raw: string | null | undefined): BotFailureClass | null {
  if (raw == null) return null;
  const decoded = decodeFailureClass(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

export function classifyBotFailure(input: {
  readonly status?: string | null | undefined;
  readonly reason?: string | null | undefined;
  readonly gateVerdict?: BotGateVerdict | null | undefined;
  readonly stalled?: boolean | undefined;
  readonly permanent?: boolean | undefined;
}): BotFailureClass {
  const reason = input.reason?.trim() ?? "";
  if (input.gateVerdict === "block" || QUALITY_REJECTED_PATTERN.test(reason)) {
    return "quality_rejected";
  }
  if (
    input.stalled === true ||
    input.status === "timed_out" ||
    input.status === "silent_failure" ||
    STALLED_PATTERN.test(reason)
  ) {
    return "stalled";
  }
  if (DISPATCH_INVALID_PATTERN.test(reason)) {
    return "dispatch_invalid";
  }
  if (input.permanent === true || RUNTIME_FATAL_PATTERN.test(reason)) {
    return "runtime_fatal";
  }
  return "runtime_transient";
}

export function formatFailureSummaryWithClass(
  failureClass: BotFailureClass | null | undefined,
  summary: string | null | undefined,
): string {
  const trimmed = summary?.trim() ?? "";
  if (!failureClass) return trimmed;
  const prefix = `[${failureClass}]`;
  if (trimmed.length === 0) return prefix;
  if (trimmed.startsWith(prefix)) return trimmed;
  return `${prefix} ${trimmed}`;
}
