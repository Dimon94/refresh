import type { Avatar3DShape } from "../../../../../packages/client-runtime/src/botAvatarMotion";
import { createAvatarPressPlayer } from "../../../../../packages/client-runtime/src/botAvatarPress";

const HOLD_MS = 480;

export function bindAvatarPress(
  button: HTMLElement,
  body: HTMLElement,
  options: {
    interactive: boolean;
    shape: () => Avatar3DShape;
    seed: string | undefined;
    webgl: () => boolean;
    reduced: () => boolean;
    visible: () => boolean;
    tilt: (lean: number) => void;
    blink: () => void;
    resetGaze: () => void;
  },
) {
  const win = button.ownerDocument.defaultView!;
  const player = createAvatarPressPlayer(Math.random, options.seed);
  let press: { x: number; y: number; id: number; start: number; lean: number } | undefined;
  let response: Animation | undefined;

  function play(poses: Keyframe[], duration: number, hold = false) {
    const { transform, filter } = win.getComputedStyle(body);
    // Sample the actual pose before replacing a dance or an unfinished rebound.
    for (const animation of body.getAnimations()) animation.cancel();
    response = body.animate(
      [{ transform, filter }, ...poses].map((frame) => ({
        easing: "cubic-bezier(.25,.75,.3,1)",
        filter: "none",
        ...frame,
      })),
      { duration, fill: hold ? "forwards" : "none" },
    );
  }

  function release() {
    const current = press;
    press = undefined;
    if (!options.interactive && current && button.hasPointerCapture(current.id))
      button.releasePointerCapture(current.id);
  }

  function cancel() {
    release();
    response?.cancel();
    response = undefined;
    options.resetGaze();
  }

  function reply(long: boolean, lean: number) {
    if (!options.visible()) return;
    if (options.reduced()) {
      play([{ filter: "brightness(1.18)" }, {}], 160);
      return;
    }
    options.blink();
    const move = !long && player.start(options.shape());
    if (move) {
      if (options.webgl()) {
        if (body.getAnimations().length) play([{}], 110);
      } else {
        let angle = 0;
        const poses = Array.from({ length: 24 }, (_, index) => {
          const frame = move.sample((index + 1) / 24);
          const [x, y, z, w] = frame.rotation ?? [0, 0, 0, 1];
          const delta = 2 * Math.atan2(z, w) - angle;
          angle += Math.atan2(Math.sin(delta), Math.cos(delta));
          const width = (frame.width ?? 1) * (1 - 0.48 * y * y);
          const height = (frame.height ?? 1) * (1 - 0.68 * x * x);
          return {
            transform: `translate(${(frame.x ?? 0) * 55}%,${(frame.y ?? 0) * -55}%) rotate(${angle}rad) scale(${width},${height})`,
            easing: "linear",
          };
        });
        play(poses, move.ms);
        player.reset();
      }
      return;
    }
    if (options.interactive) return;
    play(
      [
        ...(long
          ? []
          : [
              { transform: `translateY(5%) rotate(${lean * 6}deg) scale(1.09, .83)`, offset: 0.14 },
            ]),
        {
          transform: `translateY(-9%) rotate(${-lean * 9}deg) scale(.96, 1.1)`,
          filter: "brightness(1.14)",
          offset: long ? 0.31 : 0.45,
        },
        { transform: "translateY(2%) scale(1.04, .95)", offset: 0.72 },
        {},
      ],
      long ? 340 : 440,
    );
  }

  function down(event: PointerEvent) {
    // The sidebar has separate pointer and touch sensors for long-press sorting.
    if (!options.interactive) event.stopPropagation();
    if (press || !event.isPrimary || event.button !== 0 || !options.visible()) return;
    const rect = button.getBoundingClientRect();
    const lean = (2 * (event.clientX - rect.left)) / rect.width - 1;
    press = {
      x: event.clientX,
      y: event.clientY,
      id: event.pointerId,
      start: event.timeStamp,
      lean,
    };
    if (!options.interactive) button.setPointerCapture(event.pointerId);
    if (options.reduced()) {
      play([{ filter: "brightness(1.18)" }], 0, true);
      return;
    }
    if (options.interactive) return;
    options.tilt(lean);
    const duration = HOLD_MS + 360;
    play(
      [
        { transform: `translateY(4%) rotate(${lean * 7}deg) scale(1.07, .86)`, offset: 0.12 },
        {
          transform: `translateY(7%) rotate(${lean * 11}deg) scale(1.12, .76)`,
          offset: HOLD_MS / duration,
        },
        {
          transform: `translateY(-3%) rotate(${-lean * 8}deg) scale(1.14)`,
          filter: "brightness(1.18)",
          offset: 0.76,
        },
        { transform: "translateY(3%) scale(1.13, .96)", offset: 0.89 },
        { transform: `rotate(${-lean * 7}deg) scale(1.11, 1.07)`, filter: "brightness(1.1)" },
      ],
      duration,
      true,
    );
  }

  function move(event: PointerEvent) {
    if (event.pointerId !== press?.id) return;
    if (options.interactive && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) {
      release();
      response?.cancel();
      return;
    }
    const rect = button.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientX >= rect.right ||
      event.clientY < rect.top ||
      event.clientY >= rect.bottom
    )
      cancel();
  }

  const controller = new AbortController();
  const { signal } = controller;
  button.addEventListener("pointerdown", down, { signal });
  button.addEventListener("touchstart", (event) => event.stopPropagation(), {
    signal,
    passive: true,
  });
  button.addEventListener("pointermove", move, { signal });
  button.addEventListener(
    "pointerup",
    (event) => {
      move(event);
      if (event.pointerId !== press?.id) return;
      const { start, lean } = press;
      release();
      reply(event.timeStamp - start >= HOLD_MS, lean);
    },
    { signal },
  );
  for (const type of ["pointercancel", "lostpointercapture", "pointerleave"] as const) {
    button.addEventListener(
      type,
      (event) => {
        if (event.pointerId === press?.id) cancel();
      },
      { signal },
    );
  }
  button.addEventListener(
    "click",
    (event) => {
      if (event.detail === 0 && !press) reply(false, 0);
    },
    { signal },
  );
  button.addEventListener(
    "contextmenu",
    (event) => {
      if (!(event instanceof PointerEvent && event.pointerType === "touch")) return;
      event.preventDefault();
      event.stopPropagation();
    },
    { signal },
  );
  return {
    step: player.step,
    playing: player.active,
    reset: player.reset,
    active: () => player.active() || !!press || response?.playState === "running",
    cancel,
    dispose() {
      controller.abort();
      release();
      response?.cancel();
    },
  };
}
