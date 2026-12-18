import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function TeamLeadMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="TeamLead"
      height={props.height}
      width={props.height}
      viewBox="0 0 24 24"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <ThemedPath
        d="M4 3L8 7L4 11M4 13L8 17L4 21"
        color={props.color}
        colorClassName={props.colorClassName}
        stroke="currentColor"
        fill="none"
        strokeWidth={2}
      />
      <ThemedPath
        d="M11 4H15L22 12L15 20H11L18 12Z"
        color={props.color}
        colorClassName={props.colorClassName}
        stroke="currentColor"
        fill="currentColor"
        strokeWidth={1.5}
      />
    </Svg>
  );
}
