import type { BotAvatar } from "@t3tools/contracts/bots";
import { View } from "react-native";

import { botAvatarFill } from "../state/bots";
import { AppText as Text } from "./ui/AppText";

export function BotAvatarDot(props: {
  readonly avatar: BotAvatar;
  readonly name: string;
  readonly size?: number;
}) {
  const size = props.size ?? 16;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: botAvatarFill(props.avatar),
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text
        allowFontScaling={false}
        className="font-t3-bold"
        style={{ color: "#1f1a24", fontSize: Math.round(size * 0.55), lineHeight: size }}
      >
        {Array.from(props.name.trim())[0]?.toUpperCase() ?? ""}
      </Text>
    </View>
  );
}
