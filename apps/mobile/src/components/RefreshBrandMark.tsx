import type { ColorValue } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedCircle = withUniwind(Circle);

export function RefreshBrandMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg height={props.height} width={(props.height * 1608) / 1088} viewBox="220 480 1608 1088">
      <ThemedCircle
        cx={768}
        cy={1024}
        r={470}
        fill="none"
        stroke="currentColor"
        strokeWidth={120}
        color={props.color}
        colorClassName={props.colorClassName}
      />
      <ThemedCircle
        cx={1280}
        cy={1024}
        r={470}
        fill="none"
        stroke="currentColor"
        strokeWidth={120}
        color={props.color}
        colorClassName={props.colorClassName}
      />
    </Svg>
  );
}
