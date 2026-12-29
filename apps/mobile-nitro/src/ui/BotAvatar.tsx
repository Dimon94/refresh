import type { AvatarEyes, AvatarShape, BotAvatar as Avatar } from "@t3tools/contracts/bots";
import { Image } from "nitro-ui-renderer";

import { botAvatarFill } from "../state/bots.ts";
import { svgImageLoaderFor } from "./RemoteImage.tsx";

// Mirrors the static pose of apps/web/src/bots/BotAvatar.tsx (no motion or accessory layer).
const SILHOUETTES: Readonly<Record<AvatarShape, string>> = {
  blob: "M4 13C4 6 9 3 13 4c5 0 8 4 8 9 0 5-4 8-9 8s-8-3-8-8Z",
  pill: "M9 5h6a7 7 0 1 1 0 14H9A7 7 0 0 1 9 5Z",
  drop: "M12 3c3 4 8 8 8 12a8 8 0 1 1-16 0c0-4 5-8 8-12Z",
  pebble: "M4 9c2-4 8-6 12-4s6 7 4 11-7 5-11 4-7-6-5-11Z",
  flower: "M8 6c1-5 7-5 8 0 5-2 8 3 4 6 4 4 0 9-4 6-1 5-7 5-8 0-4 3-8-2-4-6-4-3-1-8 4-6Z",
  cloud: "M5 10c0-4 5-6 8-3 3-2 7-1 7 3 4 2 2 8-2 8H6c-6 0-6-7-1-8Z",
  ghost: "M4 12a8 8 0 0 1 16 0v8l-4-2-4 2-4-2-4 2Z",
  cat: "M4 5l5 3h6l5-3v9c0 4-4 6-8 6s-8-2-8-6Z",
  hex: "M8 4h8l5 8-5 8H8l-5-8Z",
  circle: "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Z",
  bean: "M4 13c0-5 3-9 8-9 5 0 8 3 8 6 0 4-4 3-5 7-2 6-11 4-11-4Z",
  tri: "M11 4a1 1 0 0 1 2 0l8 13a2 2 0 0 1-2 3H5a2 2 0 0 1-2-3Z",
  donut: "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Zm0 5a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
  cube: "M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z",
  star: "M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.8 1-6.1-4.4-4.3 6.1-.9Z",
  cushion: "M5 7c0-2 2-3 7-3s7 1 7 3c1 2 1 8 0 10 0 2-2 3-7 3s-7-1-7-3c-1-2-1-8 0-10Z",
  crescent: "M15 4a8 8 0 1 0 4 14.9A7 7 0 1 1 15 4Z",
  twin: "M8 5a5 5 0 0 1 4 2 5 5 0 1 1 4 12H8A5 5 0 1 1 8 5Z",
};

const EYES: Readonly<Record<AvatarEyes, string>> = {
  marks: "M9 11v3m6-3v3",
  dot: "M9 13h.1m6 0h.1",
  oval: "M9 11.5v2m6-2v2",
  pixel: "M9 12v2m6-2v2",
  sleepy: "M8 13l2 1m4 0 2-1",
  squint: "M8 13h2.2m3.6 0H16",
  smile: "M7.8 13.5q1.4-2 2.8 0m2.8 0q1.4-2 2.8 0",
  wink: "M9 12.2v1.6m4.4-.3q1.4-1.8 2.8 0",
  tired: "M8.5 12.5h1m5 0h1M8 14.8q1 .8 2 0m4 0q1 .8 2 0",
  none: "",
};

function botAvatarSvg(avatar: Avatar): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><g transform="translate(4 4)">` +
    `<path d="${SILHOUETTES[avatar.shape]}" fill="${botAvatarFill(avatar)}"/>` +
    `<path d="${EYES[avatar.eyes]}" fill="none" stroke="#1f1a24" stroke-linecap="round" stroke-width="1.9"/>` +
    `</g></svg>`
  );
}

export function BotAvatar(props: { readonly avatar: Avatar; readonly size: number }) {
  const uri = "data:image/svg+xml," + encodeURIComponent(botAvatarSvg(props.avatar));
  return (
    <Image
      image={svgImageLoaderFor(uri, props.size * 3)}
      layout={{ width: props.size, height: props.size }}
    />
  );
}
