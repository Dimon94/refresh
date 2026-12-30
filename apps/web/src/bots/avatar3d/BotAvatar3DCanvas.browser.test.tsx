import { useState } from "react";
import {
  createAvatarPressPlayer,
  type AvatarPressPose,
} from "../../../../../packages/client-runtime/src/botAvatarPress";
import {
  createBotAvatarMotionState,
  stepBotAvatarMotion,
  type Avatar3DShape,
  type AvatarEyeStyle,
} from "../../../../../packages/client-runtime/src/botAvatarMotion";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { createAvatarRunningLoop } from "./avatarRunningLoop";
import {
  AVATAR_SDF_VERTEX_SHADER,
  BotAvatar25DSvg,
  BotAvatarEyePicker,
  BotAvatar3DCanvas,
  createAvatar3DRenderPool,
  getActiveAvatar3DRafCount,
} from "./index";

describe("BotAvatar3DCanvas", () => {
  it("continues compositor playback past two full cycles without requesting another WebGL draw", async () => {
    await using screen = await render(<canvas width={16} height={16} />, { router: false });
    const host = screen.container;
    const canvas = host.querySelector("canvas")!;
    const loop = createAvatarRunningLoop(canvas, 16)!;
    try {
      let draws = 0;
      const renderFrame = () => {
        draws += 1;
      };
      for (let frame = 0; frame < 120; frame++) loop.draw(false, renderFrame);
      const animation = host.querySelectorAll("canvas")[1]!.getAnimations()[0]!;
      expect(animation.effect?.getTiming().iterations).toBe(Infinity);
      animation.currentTime = 9000;
      expect(loop.progress()).toBeCloseTo(0.25);
      animation.currentTime = 11000;
      expect(loop.progress()).toBeCloseTo(0.75);
      expect(loop.draw(false, renderFrame)).toBe(false);
      expect(draws).toBe(120);
    } finally {
      loop.dispose();
    }
    expect(host.querySelectorAll("canvas")).toHaveLength(1);
    expect(canvas.hidden).toBe(false);
  });

  it("parks a background run when hidden or reduced and cancels playback on opt-out", async () => {
    const pool = createAvatar3DRenderPool({
      allowSoftwareRenderer: true,
      slowFrameThresholdMs: Infinity,
    });
    const props = {
      shape: "cube",
      color: "violet",
      activityState: "thinking",
      backgroundRunning: true,
      motion: "active",
      size: 48,
      pool,
    } as const;
    try {
      await using screen = await render(<BotAvatar3DCanvas {...props} />, { router: false });
      const root = screen.container.querySelector("[data-bot-avatar-3d]")!;
      expect(root.getAttribute("data-bot-avatar-running-motion")).toBe("orbital-scan");
      expect(getActiveAvatar3DRafCount()).toBe(1);
      const sheet = root.querySelectorAll("canvas")[1];
      expect(sheet).toBeDefined();
      await screen.rerender(
        <BotAvatar3DCanvas {...props} activityState="working" backgroundRunning={false} />,
      );
      expect(root.querySelectorAll("canvas")[1]).toBe(sheet);
      await screen.rerender(<BotAvatar3DCanvas {...props} />);
      expect(root.querySelectorAll("canvas")[1]).toBe(sheet);
      const doc = root.ownerDocument;
      const hidden = Object.getOwnPropertyDescriptor(doc, "hidden");
      try {
        Object.defineProperty(doc, "hidden", { configurable: true, value: true });
        doc.dispatchEvent(new Event("visibilitychange"));
        expect(getActiveAvatar3DRafCount()).toBe(0);
        expect(root.querySelectorAll("canvas")).toHaveLength(1);
      } finally {
        if (hidden) Object.defineProperty(doc, "hidden", hidden);
        else Reflect.deleteProperty(doc, "hidden");
        doc.dispatchEvent(new Event("visibilitychange"));
      }
      expect(getActiveAvatar3DRafCount()).toBe(1);
      await screen.rerender(<BotAvatar3DCanvas {...props} reducedMotion />);
      expect(getActiveAvatar3DRafCount()).toBe(0);
      await screen.rerender(
        <BotAvatar3DCanvas {...props} activityState="working" runningMotion="none" key="off" />,
      );
      expect(getActiveAvatar3DRafCount()).toBe(0);
      expect(screen.container.querySelectorAll("canvas")).toHaveLength(1);
      await screen.rerender(
        <BotAvatar3DCanvas {...props} backgroundRunning={false} reducedMotion />,
      );
      expect(screen.container.querySelector("[data-bot-avatar-running-motion]")).toBeNull();
    } finally {
      pool.dispose();
    }
  });
  it("renders a 3D plush donut cleanly in Chromium with 0 active rAF when idle or reduced-motion", async () => {
    const pool = createAvatar3DRenderPool({ allowSoftwareRenderer: true });
    try {
      await using screen = await render(
        <BotAvatar3DCanvas
          shape="donut"
          material="plush"
          color="blue"
          activityState="idle"
          size="stage"
          pool={pool}
        />,
        // Isolated canvas unit fixture; no router needed.
        { router: false },
      );

      const root = screen.container.querySelector("[data-bot-avatar-3d]");
      expect(root).not.toBeNull();
      expect(root?.getAttribute("data-bot-avatar-shape")).toBe("donut");
      expect(root?.getAttribute("data-bot-avatar-material")).toBe("plush");
      expect(getActiveAvatar3DRafCount()).toBe(0);

      expect(root?.getAttribute("data-bot-avatar-tier")).toBe("webgl2");
      {
        const canvas = root!.querySelector("canvas");
        expect(canvas).not.toBeNull();
        expect(canvas!.width).toBeGreaterThanOrEqual(148);
        const ctx = canvas!.getContext("2d");
        const pixels = ctx!.getImageData(0, 0, canvas!.width, canvas!.height).data;
        let nonZeroAlpha = 0;
        for (let i = 3; i < pixels.length; i += 4) {
          if (pixels[i]! > 20) nonZeroAlpha += 1;
        }
        expect(nonZeroAlpha).toBeGreaterThan(200);
        expect(pool.getCacheStats().size).toBeGreaterThanOrEqual(1);
      }

      await screen.rerender(
        <BotAvatar3DCanvas
          shape="star"
          material="crystal"
          color="violet"
          activityState="working"
          size="hero"
          reducedMotion
          pool={pool}
        />,
      );
      expect(getActiveAvatar3DRafCount()).toBe(0);
    } finally {
      pool.dispose();
    }
  });

  it("falls back seamlessly to BotAvatar25DSvg when software GL is detected or force25D is set", async () => {
    const swPool = createAvatar3DRenderPool({
      rendererOverride: "ANGLE (Google, SwiftShader)",
    });
    try {
      await using screen = await render(
        <BotAvatar3DCanvas
          shape="donut"
          material="plush"
          color="blue"
          activityState="idle"
          size="hero"
          pool={swPool}
        />,
        // Isolated fallback fixture; no router needed.
        { router: false },
      );

      const root = screen.container.querySelector("[data-bot-avatar-3d]");
      expect(root?.getAttribute("data-bot-avatar-tier")).toBe("2.5d");
      const svg = root?.querySelector("[data-bot-avatar-3d-fallback='2.5d']");
      expect(svg).not.toBeNull();
      expect(getActiveAvatar3DRafCount()).toBe(0);

      await screen.rerender(
        <BotAvatar3DCanvas
          shape="cube"
          material="wireframe"
          color="teal"
          activityState="thinking"
          size="hero"
          force25D
          interactive
        />,
      );
      await page.elementLocator(screen.container.querySelector("[data-bot-avatar-3d]")!).click();
      expect(
        screen.container
          .querySelector("[data-bot-avatar-3d-fallback='2.5d']")
          ?.getAttribute("data-bot-avatar-material"),
      ).toBe("wireframe");

      await screen.rerender(
        <BotAvatar25DSvg
          shape="donut"
          material="glazed"
          color="blue"
          eyes="oval"
          accessory="visor"
          activityState="done"
          gazeX={0.5}
          gazeY={-0.3}
          pixelSize={64}
        />,
      );
      const fallbackSvg = screen.container.querySelector("[data-bot-avatar-3d-fallback='2.5d']");
      expect(fallbackSvg?.getAttribute("data-bot-avatar-material")).toBe("glazed");
      expect(fallbackSvg?.getAttribute("data-bot-avatar-eyes")).toBe("oval");
      expect(fallbackSvg?.getAttribute("data-bot-avatar-accessory")).toBe("visor");
      expect(fallbackSvg?.getAttribute("data-bot-avatar-expression")).toBe("happy");
      expect(fallbackSvg?.querySelector("[data-bot-avatar-25d-eyes='oval']")).not.toBeNull();
      expect(fallbackSvg?.querySelector("[data-bot-avatar-25d-accessory='visor']")).not.toBeNull();
    } finally {
      swPool.dispose();
    }
  });

  it("renders material-native eyes, glasses, and controlled gaze poses with 0 idle rAF", async () => {
    const pool = createAvatar3DRenderPool({ allowSoftwareRenderer: true });
    try {
      await using screen = await render(
        <BotAvatar3DCanvas
          shape="circle"
          material="plush"
          color="blue"
          eyes="oval"
          accessory="visor"
          gaze={{ x: 0.85, y: -0.35 }}
          activityState="idle"
          size="stage"
          pool={pool}
        />,
        { router: false },
      );

      const root = screen.container.querySelector("[data-bot-avatar-3d]");
      expect(root?.getAttribute("data-bot-avatar-tier")).toBe("webgl2");
      expect(root?.getAttribute("data-bot-avatar-eyes")).toBe("oval");
      expect(root?.getAttribute("data-bot-avatar-accessory")).toBe("visor");
      expect(root?.getAttribute("data-bot-avatar-expression")).toBe("normal");
      expect(getActiveAvatar3DRafCount()).toBe(0);
    } finally {
      pool.dispose();
    }
  });

  it("solves separate donut surface depths and outward normals in the production vertex shader", () => {
    const gl = document.createElement("canvas").getContext("webgl2")!;
    const program = gl.createProgram()!;
    const buffer = gl.createBuffer()!;
    try {
      for (const [kind, source] of [
        [gl.VERTEX_SHADER, AVATAR_SDF_VERTEX_SHADER],
        [
          gl.FRAGMENT_SHADER,
          "#version 300 es\nprecision highp float; out vec4 color; void main(){color=vec4(0.);}",
        ],
      ] as const) {
        const shader = gl.createShader(kind)!;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.transformFeedbackVaryings(
        program,
        ["leftSeat", "rightSeat", "leftNormal", "rightNormal"],
        gl.INTERLEAVED_ATTRIBS,
      );
      gl.linkProgram(program);
      expect(gl.getProgramParameter(program, gl.LINK_STATUS)).toBe(true);
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, "uShapeA"), 2);
      gl.uniform4f(gl.getUniformLocation(program, "uFace"), -0.012, 0.298, 0.112, 0.74);
      gl.uniform3f(gl.getUniformLocation(program, "uScale"), 1, 1, 1);
      gl.uniform4f(gl.getUniformLocation(program, "uOrientation"), 0, 0, 0, 1);
      const data = new Float32Array(14);
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, buffer);
      gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, data.byteLength, gl.STREAM_READ);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, buffer);
      gl.enable(gl.RASTERIZER_DISCARD);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, 1);
      gl.endTransformFeedback();
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, data);
      expect(data[2]).toBeCloseTo(0.10192, 3);
      expect(data[6]).toBeCloseTo(0.14444, 3);
      expect([data[3], data[7]]).toEqual([1, 1]);
      for (const i of [8, 11]) {
        expect(Math.hypot(...data.slice(i, i + 3))).toBeCloseTo(1, 4);
        expect(data[i + 2]).toBeGreaterThan(0.8);
      }
    } finally {
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  });

  it("keeps dark inset eyes and luminous internal eyes visible through the visor", async () => {
    const pool = createAvatar3DRenderPool({
      allowSoftwareRenderer: true,
      slowFrameThresholdMs: Infinity,
    });
    try {
      await using screen = await render(
        <>
          {(["plush", "ceramic", "glass", "crystal", "wireframe", "holographic"] as const).map(
            (material) => (
              <BotAvatar3DCanvas
                key={material}
                shape="circle"
                material={material}
                color="blue"
                eyes="marks"
                accessory="visor"
                size={148}
                pool={pool}
              />
            ),
          )}
        </>,
        // Isolated material probes need no route context.
        { router: false },
      );
      const canvases = screen.container.querySelectorAll("canvas");
      expect(canvases).toHaveLength(6);
      canvases.forEach((canvas, index) => {
        const w = canvas.width;
        const ctx = canvas.getContext("2d")!;
        for (const x of [0.39, 0.61]) {
          const pixel = ctx.getImageData(Math.round(x * w), Math.round(0.43 * w), 1, 1).data;
          if (index < 2) expect(pixel[1]).toBeLessThan(110);
          else expect(pixel[1]).toBeGreaterThan(170);
          expect(pixel[3]).toBeGreaterThan(200);
        }
      });
    } finally {
      pool.dispose();
    }
  });

  it("selects sleepy, squint and tired independently and can remove the face", async () => {
    function Editor() {
      const [value, setValue] = useState<AvatarEyeStyle>("dot");
      return (
        <>
          <BotAvatarEyePicker
            label="Eyes"
            labels={{
              marks: "Marks",
              dot: "Dot",
              oval: "Oval",
              pixel: "Pixel",
              sleepy: "Sleepy",
              squint: "Squint",
              smile: "Smile",
              wink: "Wink",
              tired: "Tired",
              none: "None",
            }}
            value={value}
            onChange={setValue}
            preview={{ shape: "circle", color: "blue", force25D: true }}
          />
          <BotAvatar3DCanvas shape="donut" color="blue" eyes={value} force25D />
        </>
      );
    }
    await using screen = await render(
      <Editor />,
      // Local selection has no router state.
      { router: false },
    );
    for (const style of ["sleepy", "squint", "tired", "none"]) {
      const label = screen.container.querySelector(`label:has(input[value="${style}"])`)!;
      await page.elementLocator(label).click();
      expect(screen.container.querySelector("input:checked")?.getAttribute("value")).toBe(style);
      const avatar = screen.container.querySelector('[data-bot-avatar-shape="donut"]')!;
      expect(avatar.getAttribute("data-bot-avatar-eyes")).toBe(style);
      expect(
        avatar
          .querySelector("[data-bot-avatar-25d-eyes]")
          ?.getAttribute("data-bot-avatar-25d-eyes") ?? "none",
      ).toBe(style);
    }
  });

  it("keeps press silhouettes continuous and inside the frame", () => {
    const pool = createAvatar3DRenderPool({
      allowSoftwareRenderer: true,
      slowFrameThresholdMs: Infinity,
    });
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    const size = 96;
    function silhouette(
      shape: Avatar3DShape,
      press: AvatarPressPose,
      accessory: "none" | "loupe" = "none",
    ) {
      const state = createBotAvatarMotionState({ shape, material: "clay", activityState: "idle" });
      const { output } = stepBotAvatarMotion(state, 0, true);
      expect(
        pool.renderToCanvas(canvas, size, {
          ...output,
          shapeA: shape,
          shapeB: shape,
          materialA: "clay",
          materialB: "clay",
          colorHex: "#4f8cff",
          showShadow: false,
          accessory,
          press,
          bobY: press.y,
          scaleX: press.width,
          scaleY: press.height,
        }),
      ).toBe(true);
      return ctx.getImageData(0, 0, size, size).data.filter((_, i) => i % 4 === 3);
    }
    try {
      const draws = [0.9, 0.6, 0.3];
      const player = createAvatarPressPlayer(() => draws.shift()!);
      const relay = player.start("refresh");
      expect(relay.name).toBe("relay");
      const before = silhouette("refresh", player.step(relay.ms * 0.65)!);
      expect(player.start("refresh").name).toBe("orrery");
      const after = silhouette("refresh", player.step(0.5)!);
      const change = after.reduce((sum, n, i) => sum + Math.abs(n - before[i]!), 0);
      expect(change / (255 * after.length)).toBeLessThan(0.005);

      player.reset();
      const ripple = player.start("drop");
      expect(ripple.name).toBe("ripple");
      const drop = silhouette("drop", player.step(ripple.ms * 0.4)!);
      expect(drop.some((alpha) => alpha === 255)).toBe(true);
      const edges = drop.filter((_, i) => i % size === 0 || i % size === size - 1);
      expect(Math.max(...edges)).toBeLessThan(10);

      for (const shape of ["tri", "hex"] as const) {
        const motion = createAvatarPressPlayer(() => 0);
        const { ms } = motion.start(shape);
        const extent = (dt: number) =>
          Math.sqrt(silhouette(shape, motion.step(dt)!, "loupe").reduce((sum, a) => sum + a, 0));
        const idle = extent(0);
        const frame = 1000 / 60;
        expect(Math.abs(extent(frame) / idle - 1)).toBeLessThan(0.04);
        expect(Math.abs(extent(ms - 2 * frame) / idle - 1)).toBeLessThan(0.04);
      }
    } finally {
      pool.dispose();
    }
  });

  it("parks after a press and uses only brightness when motion is reduced", async () => {
    const pool = createAvatar3DRenderPool({
      allowSoftwareRenderer: true,
      slowFrameThresholdMs: Infinity,
    });
    const props = { shape: "refresh", color: "blue", size: 48, interactionLabel: "Ring", pool };
    try {
      await using screen = await render(<BotAvatar3DCanvas {...props} reducedMotion />, {
        router: false,
      });
      const button = screen.container.querySelector("button")!;
      button.click();
      expect(getActiveAvatar3DRafCount()).toBe(0);
      const frames = (
        button.firstElementChild!.getAnimations()[0]!.effect as KeyframeEffect
      ).getKeyframes();
      expect(frames.some((frame) => frame.filter === "brightness(1.18)")).toBe(true);
      expect(frames.every((frame) => !frame.transform || frame.transform === "none")).toBe(true);
      await screen.rerender(<BotAvatar3DCanvas {...props} />);
      button.click();
      expect(getActiveAvatar3DRafCount()).toBe(1);
      await vi.waitFor(() => expect(getActiveAvatar3DRafCount()).toBe(0), { timeout: 6000 });
    } finally {
      pool.dispose();
    }
  });

  it("ignores document pointer moves while covered by an inert modal layer and resumes after", async () => {
    const pool = createAvatar3DRenderPool({
      allowSoftwareRenderer: true,
      slowFrameThresholdMs: Infinity,
    });
    try {
      await using screen = await render(
        <div data-modal-shell="">
          <BotAvatar3DCanvas
            shape="blob"
            material="plush"
            color="amber"
            activityState="idle"
            size="hero"
            interactionLabel="Pinned bot"
            pool={pool}
          />
        </div>,
        { router: false },
      );

      const shell = screen.container.querySelector<HTMLElement>("[data-modal-shell]")!;
      const doc = shell.ownerDocument;
      const move = (clientX: number, clientY: number) =>
        doc.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerType: "mouse",
            clientX,
            clientY,
            bubbles: true,
          }),
        );

      expect(getActiveAvatar3DRafCount()).toBe(0);

      for (const attr of ["inert", "aria-hidden"] as const) {
        shell.setAttribute(attr, attr === "aria-hidden" ? "true" : "");
        move(200, 180);
        shell.querySelector("button")!.click();
        expect(getActiveAvatar3DRafCount()).toBe(0);
        shell.removeAttribute(attr);
      }

      shell.setAttribute("aria-hidden", "true");
      await screen.rerender(
        <div data-modal-shell="" aria-hidden="true">
          <BotAvatar3DCanvas
            shape="blob"
            material="plush"
            color="blue"
            activityState="idle"
            size="hero"
            interactionLabel="Pinned bot"
            pool={pool}
          />
        </div>,
      );
      move(230, 195);
      expect(getActiveAvatar3DRafCount()).toBe(0);
      const canvas = screen.container.querySelector("canvas")!;
      const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
      let bluePixels = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3]! > 20 && pixels[i + 2]! > pixels[i]!) bluePixels += 1;
      }
      expect(bluePixels).toBeGreaterThan(100);
      shell.removeAttribute("aria-hidden");

      move(260, 220);
      expect(getActiveAvatar3DRafCount()).toBe(1);
    } finally {
      pool.dispose();
    }
  });
});
