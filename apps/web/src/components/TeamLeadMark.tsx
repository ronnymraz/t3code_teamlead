import type { SVGProps } from "react";

export function TeamLeadMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      {...props}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 3L8 7L4 11M4 13L8 17L4 21" />
      <path d="M11 4H15L22 12L15 20H11L18 12Z" fill="currentColor" strokeWidth="1.5" />
    </svg>
  );
}
