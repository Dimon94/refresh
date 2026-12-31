import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

export function botSideReply(
  text: string,
  status: OrchestrationV2Run["status"],
): string | undefined {
  if (text.length > 64) return undefined;
  const phrase = text
    .trim()
    .toLowerCase()
    .replace(/[.!?。！？]+$/, "");
  if (/^(hi|hey|hello|you there|are you there)$/.test(phrase)) return "I'm here.";
  if (/^(你好|嗨|哈喽|在吗|在不在)$/.test(phrase)) return "在，直接说。";
  if (/^(thanks|thank you)$/.test(phrase)) return "You're welcome.";
  if (/^(谢谢|多谢)$/.test(phrase)) return "不客气。";

  const english = /^(status|progress|any progress|any updates?|how['’]s the progress)$/.test(
    phrase,
  );
  const chinese =
    /^(进度|进度呢|进度如何|进度怎么样|进展|进展如何|进展怎么样|有进展吗|到哪了)$/.test(phrase);
  if (!english && !chinese) return undefined;
  switch (status) {
    case "preparing":
    case "starting":
      return english ? "This turn is starting." : "当前轮次正在启动。";
    case "running":
      return english ? "This turn is still running." : "当前轮次还在运行。";
    default:
      return undefined;
  }
}
