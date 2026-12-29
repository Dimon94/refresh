import { botAvatarIconSvg } from "@t3tools/client-runtime/bot-avatar-icon";
import type { BotAvatar } from "@t3tools/contracts/bots";
import { SvgXml } from "react-native-svg";

export function BotAvatarDot(props: {
  readonly avatar: BotAvatar;
  readonly name: string;
  readonly size?: number;
}) {
  const size = props.size ?? 16;
  return (
    <SvgXml xml={botAvatarIconSvg(props.avatar)} width={size} height={size} accessible={false} />
  );
}
