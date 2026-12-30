// Bound the sheet to 120 frames at 176 px (under 15 MiB). Once filled,
// only the compositor moves it. Pointer interactions use the live canvas.
const columns = 12;
const rows = 10;
const count = columns * rows;
const duration = 4000;
const poses = Array.from({ length: count + 1 }, (_, index) => ({
  transform: `translate(${(-(index % columns) * 100) / columns}%,${(-Math.floor((index % count) / columns) * 100) / rows}%)`,
  easing: "steps(1, end)",
}));

export function createAvatarRunningLoop(canvas: HTMLCanvasElement, pixels: number) {
  const size = Math.min(pixels, 176);
  const sheet = canvas.ownerDocument.createElement("canvas");
  sheet.width = columns * size;
  sheet.height = rows * size;
  sheet.className = "absolute top-0 left-0 max-w-none";
  sheet.style.width = `${columns * 100}%`;
  sheet.style.height = `${rows * 100}%`;
  sheet.hidden = true;
  sheet.setAttribute("aria-hidden", "true");
  const ctx = sheet.getContext("2d");
  if (!ctx) return null;
  canvas.after(sheet);
  let frame = 0;
  let playback: Animation | undefined;
  return {
    progress: () =>
      playback ? (Number(playback.currentTime) % duration) / duration : frame / count,
    draw(live: boolean, render: (progress: number) => void) {
      if (!playback) {
        render(frame / count);
        ctx.drawImage(
          canvas,
          (frame % columns) * size,
          Math.floor(frame / columns) * size,
          size,
          size,
        );
        if (++frame === count) playback = sheet.animate(poses, { duration, iterations: Infinity });
      }
      sheet.hidden = !playback || live;
      canvas.hidden = !sheet.hidden;
      return !playback;
    },
    dispose() {
      playback?.cancel();
      sheet.remove();
      sheet.width = sheet.height = 0;
      canvas.hidden = false;
    },
  };
}
