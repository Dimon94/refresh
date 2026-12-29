import { botAvatarIconSvg } from "@t3tools/client-runtime/bot-avatar-icon";
import type { BotAvatar as Avatar } from "@t3tools/contracts/bots";
import { Image } from "nitro-ui-renderer";
import { svgImageLoaderFor } from "./RemoteImage.tsx";

export function BotAvatar(props: { readonly avatar: Avatar; readonly size: number }) {
  const uri = "data:image/svg+xml," + encodeURIComponent(botAvatarIconSvg(props.avatar));
  return (
    <Image
      image={svgImageLoaderFor(uri, props.size * 3)}
      layout={{ width: props.size, height: props.size }}
    />
  );
}
