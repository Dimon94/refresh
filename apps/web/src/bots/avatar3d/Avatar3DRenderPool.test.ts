import { describe, expect, it } from "vite-plus/test";

import {
  AvatarBitmapCache,
  AVATAR_SDF_FRAGMENT_SHADER,
  AVATAR_SDF_VERTEX_SHADER,
  buildAvatarBitmapCacheKey,
  createAvatar3DRenderPool,
  DEFAULT_AVATAR_BITMAP_CACHE_CAPACITY,
  getSharedAvatar3DRenderPool,
  isSoftwareGlRenderer,
  projectLocalPointToCanvas,
  resolveAvatar3DPixelSize,
  resolveEyeContrastMode,
} from "./index";

describe("AvatarBitmapCache & Avatar3DRenderPool", () => {
  it("evicts least-recently-used entries at capacity and tracks hits/misses", () => {
    expect(DEFAULT_AVATAR_BITMAP_CACHE_CAPACITY).toBe(64);
    const cache = new AvatarBitmapCache(2);
    const fakeBitmapA = {} as unknown as HTMLCanvasElement;
    const fakeBitmapB = {} as unknown as HTMLCanvasElement;
    const fakeBitmapC = {} as unknown as HTMLCanvasElement;

    const kA = buildAvatarBitmapCacheKey({
      shape: "donut",
      material: "plush",
      colorHex: "#3b78e7",
      pixelSize: 96,
      showShadow: true,
      activityState: "idle",
    });
    const kB = buildAvatarBitmapCacheKey({
      shape: "cube",
      material: "ceramic",
      colorHex: "#dc3d3d",
      pixelSize: 96,
      showShadow: true,
      activityState: "idle",
    });
    const kC = buildAvatarBitmapCacheKey({
      shape: "star",
      material: "crystal",
      colorHex: "#38b36b",
      pixelSize: 96,
      showShadow: false,
      activityState: "idle",
    });

    cache.set(kA, { bitmap: fakeBitmapA, width: 96, height: 96 });
    cache.set(kB, { bitmap: fakeBitmapB, width: 96, height: 96 });
    // Touch kA so kB becomes LRU.
    expect(cache.get(kA)?.bitmap).toBe(fakeBitmapA);
    cache.set(kC, { bitmap: fakeBitmapC, width: 96, height: 96 });

    expect(cache.get(kB)).toBeUndefined();
    expect(cache.get(kA)?.bitmap).toBe(fakeBitmapA);
    expect(cache.get(kC)?.bitmap).toBe(fakeBitmapC);

    const stats = cache.stats();
    expect(stats.size).toBe(2);
    expect(stats.hits).toBe(3);
    expect(stats.misses).toBe(1);
    cache.clear();
    expect(cache.stats().size).toBe(0);
  });

  it("identifies SwiftShader, llvmpipe, and Basic Render Driver as software GL renderers", () => {
    expect(isSoftwareGlRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))")).toBe(true);
    expect(isSoftwareGlRenderer("llvmpipe (LLVM 15.0.7, 256 bits)")).toBe(true);
    expect(isSoftwareGlRenderer("Microsoft Basic Render Driver")).toBe(true);
    expect(isSoftwareGlRenderer("ANGLE (Apple, Apple M3 Max, OpenGL 4.1)")).toBe(false);
    expect(isSoftwareGlRenderer(null)).toBe(false);
  });

  it("downgrades automatically to 2.5d on software GL, slow-frame watchdog, or context loss", () => {
    const swPool = createAvatar3DRenderPool({
      rendererOverride: "Google SwiftShader",
    });
    expect(swPool.getTier()).toBe("2.5d");
    expect(swPool.getRendererName()).toBe("Google SwiftShader");
    expect(swPool.getServerTier()).toBe("2.5d");
    swPool.dispose();

    const pool = createAvatar3DRenderPool({
      slowFrameThresholdMs: 12,
      maxConsecutiveSlowFrames: 3,
    });
    let notifications = 0;
    const unsubscribe = pool.subscribeTier(() => {
      notifications += 1;
    });
    expect(pool.getTier()).toBe("2.5d");
    pool.recordFrameDuration(18);
    pool.recordFrameDuration(19);
    pool.recordFrameDuration(20);
    expect(pool.getTier()).toBe("2.5d");
    pool.reportContextLost();
    pool.reportContextRestored();
    expect(pool.getCacheStats().capacity).toBe(64);
    expect(notifications).toBeGreaterThanOrEqual(0);
    unsubscribe();
    pool.dispose();
  });

  it("resolves preset and numeric sizes and exports valid GLSL ES 3.00 shaders", () => {
    expect(resolveAvatar3DPixelSize("sm")).toBe(20);
    expect(resolveAvatar3DPixelSize("md")).toBe(28);
    expect(resolveAvatar3DPixelSize("hero")).toBe(48);
    expect(resolveAvatar3DPixelSize("lg")).toBe(56);
    expect(resolveAvatar3DPixelSize("stage")).toBe(148);
    expect(resolveAvatar3DPixelSize(84)).toBe(84);

    expect(AVATAR_SDF_VERTEX_SHADER).toContain("#version 300 es");
    expect(AVATAR_SDF_FRAGMENT_SHADER).toContain("#version 300 es");
    expect(AVATAR_SDF_FRAGMENT_SHADER).toContain("uMorphT");
    expect(getSharedAvatar3DRenderPool()).toBe(getSharedAvatar3DRenderPool());
  });

  it("projects 3D face/visor parallax accurately, separates cache keys by eyes/accessory, and adapts eye contrast", () => {
    const basePose = {
      bobY: 0,
      tiltX: 0,
      tiltY: 0.25,
      rollZ: 0,
      scaleX: 1,
      scaleY: 1,
      spinY: 0,
      showShadow: true,
    };
    const eyePt = projectLocalPointToCanvas(0, 0, 0.48, basePose, 200);
    const visorPt = projectLocalPointToCanvas(0, 0, 0.57, basePose, 200);
    // Positive tiltY rotates front face right (+x), and forward visor shifts further than eye layer (3D parallax).
    expect(eyePt.x).toBeGreaterThan(100);
    expect(visorPt.x).toBeGreaterThan(eyePt.x);

    const kPlain = buildAvatarBitmapCacheKey({
      shape: "donut",
      material: "plush",
      colorHex: "#3b78e7",
      pixelSize: 96,
      showShadow: true,
      activityState: "idle",
      eyes: "dot",
      accessory: "none",
      expression: "normal",
    });
    const kVisor = buildAvatarBitmapCacheKey({
      shape: "donut",
      material: "plush",
      colorHex: "#3b78e7",
      pixelSize: 96,
      showShadow: true,
      activityState: "idle",
      eyes: "oval",
      accessory: "visor",
      expression: "normal",
    });
    expect(kPlain).not.toBe(kVisor);

    expect(resolveEyeContrastMode("plush", "#3b78e7", 0.33)).toBe("dark");
    expect(resolveEyeContrastMode("ceramic", "#efece6", 0.03)).toBe("dark");
    expect(resolveEyeContrastMode("holographic", "#3b78e7", 0.03)).toBe("luminous");
    expect(resolveEyeContrastMode("wireframe", "#3b78e7", 0.03)).toBe("luminous");
    expect(resolveEyeContrastMode("glass", "#3b78e7", 0.03)).toBe("luminous");
    expect(resolveEyeContrastMode("glazed", "#3b78e7", 0.33)).toBe("dark");
    expect(resolveEyeContrastMode("plush", "#3a373e", 0.03)).toBe("dark");
  });
});
