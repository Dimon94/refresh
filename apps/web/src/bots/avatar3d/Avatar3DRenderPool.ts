// Single shared offscreen WebGL2 render pool for all 3D bot avatars.
// Enforces 1 WebGL2 context app-wide, dpr <= 2, software-GL fallback,
// slow-frame watchdog, and webglcontextlost/restored recovery.

import type { AvatarPressPose } from "../../../../../packages/client-runtime/src/botAvatarPress";
import {
  AVATAR_ACCESSORIES,
  AVATAR_EYE_STYLES,
  AVATAR_MATERIAL_IDS,
  AVATAR_SHAPE_IDS,
  DEFAULT_AVATAR_ACCESSORY,
  DEFAULT_AVATAR_EYES,
  hexToRgbTuple,
  type Avatar3DShape,
  type AvatarAccessoryStyle,
  type AvatarEyeExpression,
  type AvatarEyeStyle,
  type AvatarMaterial,
} from "../../../../../packages/client-runtime/src/botAvatarMotion";
import {
  AvatarBitmapCache,
  buildAvatarBitmapCacheKey,
  type AvatarBitmapCacheStats,
} from "./AvatarBitmapCache";
import { interpolateAnchor } from "./avatarFaceLayer";
import { AVATAR_SDF_FRAGMENT_SHADER, AVATAR_SDF_VERTEX_SHADER } from "./avatarSdfShader";

export type Avatar3DRenderTier = "webgl2" | "2.5d";

export interface Avatar3DRenderParams {
  readonly shapeA: Avatar3DShape;
  readonly shapeB: Avatar3DShape;
  readonly materialA: AvatarMaterial;
  readonly materialB: AvatarMaterial;
  readonly morphT: number;
  readonly colorHex: string;
  readonly eyes?: AvatarEyeStyle;
  readonly accessory?: AvatarAccessoryStyle;
  readonly expression?: AvatarEyeExpression;
  readonly gazeX?: number;
  readonly gazeY?: number;
  readonly blinkPhase?: number;
  readonly eyeScaleX?: number;
  readonly eyeScaleY?: number;
  readonly press?: AvatarPressPose;
  readonly bobY: number;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly rollZ: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly spinY: number;
  readonly lightX: number;
  readonly lightY: number;
  readonly energy: number;
  readonly phase: number;
  readonly scan?: { readonly kind: number; readonly phase: number; readonly compact: number };
  readonly shadowScale: number;
  readonly shadowOpacity: number;
  readonly shadowOffsetX: number;
  readonly showShadow: boolean;
}

export interface Avatar3DRenderPoolOptions {
  readonly cacheCapacity?: number;
  readonly slowFrameThresholdMs?: number;
  readonly maxConsecutiveSlowFrames?: number;
  readonly allowSoftwareRenderer?: boolean;
  readonly rendererOverride?: string | null;
  readonly now?: () => number;
}

const SOFTWARE_RENDERER_RE =
  /swiftshader|llvmpipe|softpipe|mesa\s*offscreen|microsoft basic render driver|software\s+adapter|google swiftshader/i;

export function isSoftwareGlRenderer(renderer: string | null | undefined): boolean {
  if (!renderer) return false;
  return SOFTWARE_RENDERER_RE.test(renderer);
}

interface UniformLocations {
  readonly face: WebGLUniformLocation | null;
  readonly eye: WebGLUniformLocation | null;
  readonly look: WebGLUniformLocation | null;
  readonly pin: WebGLUniformLocation | null;
  readonly accessory: WebGLUniformLocation | null;
  readonly style: WebGLUniformLocation | null;

  readonly resolution: WebGLUniformLocation | null;
  readonly shapeA: WebGLUniformLocation | null;
  readonly shapeB: WebGLUniformLocation | null;
  readonly materialA: WebGLUniformLocation | null;
  readonly materialB: WebGLUniformLocation | null;
  readonly morphT: WebGLUniformLocation | null;
  readonly baseColor: WebGLUniformLocation | null;
  readonly bobY: WebGLUniformLocation | null;
  readonly rotation: WebGLUniformLocation | null;
  readonly detail: WebGLUniformLocation | null;
  readonly orientation: WebGLUniformLocation | null;
  readonly press: WebGLUniformLocation | null;
  readonly scale: WebGLUniformLocation | null;
  readonly lightOffset: WebGLUniformLocation | null;
  readonly energy: WebGLUniformLocation | null;
  readonly scan: WebGLUniformLocation | null;
  readonly phase: WebGLUniformLocation | null;
  readonly shadowScale: WebGLUniformLocation | null;
  readonly shadowOpacity: WebGLUniformLocation | null;
  readonly shadowOffsetX: WebGLUniformLocation | null;
  readonly showShadow: WebGLUniformLocation | null;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const vert = compileShader(gl, gl.VERTEX_SHADER, AVATAR_SDF_VERTEX_SHADER);
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, AVATAR_SDF_FRAGMENT_SHADER);
  if (!vert || !frag) {
    if (vert) gl.deleteShader(vert);
    if (frag) gl.deleteShader(frag);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return null;
  }
  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);
  gl.deleteShader(vert);
  gl.deleteShader(frag);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function queryUniforms(gl: WebGL2RenderingContext, program: WebGLProgram): UniformLocations {
  return {
    face: gl.getUniformLocation(program, "uFace"),
    eye: gl.getUniformLocation(program, "uEye"),
    look: gl.getUniformLocation(program, "uLook"),
    pin: gl.getUniformLocation(program, "uPin"),
    accessory: gl.getUniformLocation(program, "uAccessory"),
    style: gl.getUniformLocation(program, "uStyle"),
    resolution: gl.getUniformLocation(program, "uResolution"),
    shapeA: gl.getUniformLocation(program, "uShapeA"),
    shapeB: gl.getUniformLocation(program, "uShapeB"),
    materialA: gl.getUniformLocation(program, "uMaterialA"),
    materialB: gl.getUniformLocation(program, "uMaterialB"),
    morphT: gl.getUniformLocation(program, "uMorphT"),
    baseColor: gl.getUniformLocation(program, "uBaseColor"),
    bobY: gl.getUniformLocation(program, "uBobY"),
    rotation: gl.getUniformLocation(program, "uRotation"),
    detail: gl.getUniformLocation(program, "uDetail"),
    orientation: gl.getUniformLocation(program, "uOrientation"),
    press: gl.getUniformLocation(program, "uPress"),
    scale: gl.getUniformLocation(program, "uScale"),
    lightOffset: gl.getUniformLocation(program, "uLightOffset"),
    energy: gl.getUniformLocation(program, "uEnergy"),
    scan: gl.getUniformLocation(program, "uScan"),
    phase: gl.getUniformLocation(program, "uPhase"),
    shadowScale: gl.getUniformLocation(program, "uShadowScale"),
    shadowOpacity: gl.getUniformLocation(program, "uShadowOpacity"),
    shadowOffsetX: gl.getUniformLocation(program, "uShadowOffsetX"),
    showShadow: gl.getUniformLocation(program, "uShowShadow"),
  };
}

function readRendererString(gl: WebGL2RenderingContext): string | null {
  const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
  if (debugExt) {
    const unmasked = gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL);
    if (typeof unmasked === "string" && unmasked.length > 0) {
      return unmasked;
    }
  }
  const fallback = gl.getParameter(gl.RENDERER);
  return typeof fallback === "string" && fallback.length > 0 ? fallback : null;
}

export interface Avatar3DRenderPool {
  readonly getTier: () => Avatar3DRenderTier;
  readonly getServerTier: () => Avatar3DRenderTier;
  readonly subscribeTier: (listener: () => void) => () => void;
  readonly getRendererName: () => string | null;
  readonly renderToCanvas: (
    target: HTMLCanvasElement,
    pixelSize: number,
    params: Avatar3DRenderParams,
    staticCacheInfo?: { readonly activityState: string },
  ) => boolean;
  readonly recordFrameDuration: (durationMs: number) => void;
  readonly reportContextLost: () => void;
  readonly reportContextRestored: () => void;
  readonly getCacheStats: () => AvatarBitmapCacheStats;
  readonly dispose: () => void;
}

export function createAvatar3DRenderPool(
  options: Avatar3DRenderPoolOptions = {},
): Avatar3DRenderPool {
  const slowThresholdMs = options.slowFrameThresholdMs ?? 12;
  const maxSlowFrames = options.maxConsecutiveSlowFrames ?? 5;
  const allowSoftwareRenderer = options.allowSoftwareRenderer ?? false;
  const now = options.now ?? (() => globalThis.performance.now());
  const bitmapCache = new AvatarBitmapCache(options.cacheCapacity);
  const tierListeners = new Set<() => void>();

  let tier: Avatar3DRenderTier = "2.5d";
  let initialized = false;
  let disposed = false;
  let consecutiveSlowFrames = 0;
  let rendererName: string | null = options.rendererOverride ?? null;

  let surface: OffscreenCanvas | HTMLCanvasElement | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let vao: WebGLVertexArrayObject | null = null;
  let uniforms: UniformLocations | null = null;
  let currentWidth = 0;

  const notifyTier = () => {
    for (const listener of tierListeners) {
      listener();
    }
  };

  const setTier = (next: Avatar3DRenderTier) => {
    if (tier === next) return;
    tier = next;
    notifyTier();
  };

  const handleContextLost = (event?: Event) => {
    event?.preventDefault();
    program = null;
    vao = null;
    uniforms = null;
    bitmapCache.clear();
    setTier("2.5d");
  };

  const buildPipeline = (): boolean => {
    if (!gl || gl.isContextLost()) return false;
    const nextProgram = createProgram(gl);
    if (!nextProgram) return false;
    const nextVao = gl.createVertexArray();
    if (!nextVao) {
      gl.deleteProgram(nextProgram);
      return false;
    }
    program = nextProgram;
    vao = nextVao;
    uniforms = queryUniforms(gl, nextProgram);
    return true;
  };

  const handleContextRestored = () => {
    if (disposed || !gl || consecutiveSlowFrames >= maxSlowFrames) return;
    rendererName = options.rendererOverride ?? readRendererString(gl);
    if (!allowSoftwareRenderer && isSoftwareGlRenderer(rendererName)) return;
    consecutiveSlowFrames = 0;
    if (buildPipeline()) {
      setTier("webgl2");
    } else {
      setTier("2.5d");
    }
  };

  const ensureInitialized = () => {
    if (initialized || disposed) return;
    initialized = true;

    if (options.rendererOverride !== undefined) {
      rendererName = options.rendererOverride;
      if (!allowSoftwareRenderer && isSoftwareGlRenderer(rendererName)) {
        setTier("2.5d");
        return;
      }
    }

    if (typeof document === "undefined" && typeof OffscreenCanvas === "undefined") {
      setTier("2.5d");
      return;
    }

    try {
      if (typeof OffscreenCanvas !== "undefined") {
        surface = new OffscreenCanvas(128, 128);
      } else if (typeof document !== "undefined") {
        const canvas = document.createElement("canvas");
        canvas.width = 128;
        canvas.height = 128;
        surface = canvas;
      }
      if (!surface) {
        setTier("2.5d");
        return;
      }

      const contextAttrs: WebGLContextAttributes = {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true,
        powerPreference: "low-power",
      };
      const ctx = surface.getContext("webgl2", contextAttrs) as WebGL2RenderingContext | null;
      if (!ctx) {
        setTier("2.5d");
        return;
      }

      rendererName = options.rendererOverride ?? readRendererString(ctx);
      if (!allowSoftwareRenderer && isSoftwareGlRenderer(rendererName)) {
        setTier("2.5d");
        return;
      }

      gl = ctx;
      if ("addEventListener" in surface) {
        surface.addEventListener("webglcontextlost", handleContextLost);
        surface.addEventListener("webglcontextrestored", handleContextRestored);
      }

      if (!buildPipeline()) {
        setTier("2.5d");
        return;
      }

      setTier("webgl2");
    } catch {
      setTier("2.5d");
    }
  };

  const recordFrameDuration = (durationMs: number) => {
    if (durationMs > slowThresholdMs) {
      consecutiveSlowFrames += 1;
      if (consecutiveSlowFrames >= maxSlowFrames) {
        setTier("2.5d");
      }
    } else {
      consecutiveSlowFrames = 0;
    }
  };

  const renderToCanvas = (
    target: HTMLCanvasElement,
    pixelSize: number,
    params: Avatar3DRenderParams,
    staticCacheInfo?: { readonly activityState: string },
  ): boolean => {
    ensureInitialized();
    if (
      tier !== "webgl2" ||
      !gl ||
      !surface ||
      !program ||
      !vao ||
      !uniforms ||
      gl.isContextLost()
    ) {
      return false;
    }

    const clampedSize = Math.max(16, Math.min(512, Math.round(pixelSize)));
    const targetCtx = target.getContext("2d");
    if (!targetCtx) return false;

    if (target.width !== clampedSize || target.height !== clampedSize) {
      target.width = clampedSize;
      target.height = clampedSize;
    }

    const resolvedEyes = params.eyes ?? DEFAULT_AVATAR_EYES;
    const resolvedAccessory = params.accessory ?? DEFAULT_AVATAR_ACCESSORY;
    const resolvedExpression = params.expression ?? "normal";

    const cacheKey =
      staticCacheInfo && !params.scan
        ? buildAvatarBitmapCacheKey({
            shape: params.shapeA,
            material: params.materialA,
            colorHex: params.colorHex,
            pixelSize: clampedSize,
            showShadow: params.showShadow,
            activityState: staticCacheInfo.activityState,
            eyes: resolvedEyes,
            accessory: resolvedAccessory,
            expression: resolvedExpression,
          })
        : null;

    if (cacheKey) {
      const cached = bitmapCache.get(cacheKey);
      if (cached) {
        targetCtx.clearRect(0, 0, clampedSize, clampedSize);
        targetCtx.drawImage(cached.bitmap, 0, 0, clampedSize, clampedSize);
        return true;
      }
    }

    const startMs = now();

    if (clampedSize > currentWidth) {
      currentWidth = Math.max(128, 2 ** Math.ceil(Math.log2(clampedSize)));
      surface.width = currentWidth;
      surface.height = currentWidth;
    }
    gl.viewport(0, 0, clampedSize, clampedSize);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, clampedSize, clampedSize);

    gl.useProgram(program);
    gl.bindVertexArray(vao);

    const [r, g, b] = hexToRgbTuple(params.colorHex);
    gl.uniform2f(uniforms.resolution, clampedSize, clampedSize);
    gl.uniform1i(uniforms.shapeA, AVATAR_SHAPE_IDS[params.shapeA]);
    gl.uniform1i(uniforms.shapeB, AVATAR_SHAPE_IDS[params.shapeB]);
    gl.uniform1i(uniforms.materialA, AVATAR_MATERIAL_IDS[params.materialA]);
    gl.uniform1i(uniforms.materialB, AVATAR_MATERIAL_IDS[params.materialB]);
    gl.uniform1f(uniforms.morphT, params.morphT);
    gl.uniform3f(uniforms.baseColor, r, g, b);
    gl.uniform1f(uniforms.bobY, params.bobY);
    gl.uniform3f(uniforms.rotation, params.tiltX, params.tiltY + params.spinY, params.rollZ);
    const press = params.press;
    gl.uniform3f(uniforms.scale, params.scaleX, params.scaleY, press?.depth ?? 1);
    gl.uniform2f(uniforms.detail, press?.detail ?? 0, press?.fade ?? 0);
    if (press) {
      gl.uniform4f(uniforms.orientation, ...press.rotation);
      gl.uniform4f(uniforms.press, press.x, press.weight, press.flex, press.twist);
    } else {
      gl.uniform4f(uniforms.orientation, 0, 0, 0, 1);
      gl.uniform4f(uniforms.press, 0, 0, 0, 0);
    }
    gl.uniform2f(uniforms.lightOffset, params.lightX, params.lightY);
    gl.uniform1f(uniforms.energy, params.energy);
    const anchor = interpolateAnchor(params.shapeA, params.shapeB, params.morphT);
    gl.uniform4f(uniforms.face, anchor.faceX, anchor.faceY, anchor.eyeSpacing, anchor.eyeScale);
    const smile =
      resolvedExpression === "happy" &&
      (resolvedEyes === "dot" || resolvedEyes === "oval" || resolvedEyes === "marks");
    gl.uniform1i(uniforms.style, AVATAR_EYE_STYLES.indexOf(smile ? "smile" : resolvedEyes));
    gl.uniform1i(uniforms.accessory, AVATAR_ACCESSORIES.indexOf(resolvedAccessory));
    const pin =
      resolvedAccessory === "code"
        ? anchor.codePos
        : resolvedAccessory === "bolt"
          ? anchor.boltPos
          : resolvedAccessory === "quill"
            ? anchor.quillPos
            : anchor.loupePos;
    gl.uniform3f(uniforms.pin, ...pin);
    const slope =
      resolvedExpression === "happy" && !smile
        ? 0.24
        : resolvedExpression === "error"
          ? -0.31
          : resolvedExpression === "working"
            ? 0.13
            : 0;
    const openness =
      resolvedExpression === "happy" && !smile && resolvedEyes !== "smile"
        ? 0.39
        : resolvedExpression === "error"
          ? 0.58
          : 1;
    gl.uniform4f(
      uniforms.eye,
      params.eyeScaleX ?? 1,
      (params.eyeScaleY ?? 1 - (params.blinkPhase ?? 0)) * openness,
      slope,
      resolvedExpression === "thinking" ? 0.22 : 0,
    );
    // Keep both eyes inside their local socket ellipse even when the head
    // is still turning away from a new target. The visor needs room for parallax.
    const lookX = (params.gazeX ?? 0) - params.tiltY * 1.35;
    const lookY = (params.gazeY ?? 0) - params.tiltX * 1.35;
    const travel =
      (resolvedAccessory === "visor" ? 0.48 : 0.82) / Math.max(1, Math.hypot(lookX, lookY));
    gl.uniform2f(
      uniforms.look,
      lookX * anchor.gazeRangeX * travel,
      -lookY * anchor.gazeRangeY * travel,
    );
    gl.uniform3f(
      uniforms.scan,
      params.scan?.kind ?? -1,
      params.scan?.phase ?? 0,
      params.scan?.compact ?? 0,
    );
    gl.uniform1f(uniforms.phase, staticCacheInfo ? 0 : params.phase);
    gl.uniform1f(uniforms.shadowScale, params.shadowScale);
    gl.uniform1f(uniforms.shadowOpacity, params.shadowOpacity);
    gl.uniform1f(uniforms.shadowOffsetX, params.shadowOffsetX);
    gl.uniform1f(uniforms.showShadow, params.showShadow ? 1 : 0);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    targetCtx.clearRect(0, 0, clampedSize, clampedSize);
    // WebGL's lower-left viewport maps to the bottom strip in Canvas2D.
    targetCtx.drawImage(
      surface,
      0,
      currentWidth - clampedSize,
      clampedSize,
      clampedSize,
      0,
      0,
      clampedSize,
      clampedSize,
    );

    if (cacheKey) {
      if (typeof OffscreenCanvas !== "undefined") {
        const snapshot = new OffscreenCanvas(clampedSize, clampedSize);
        const snapCtx = snapshot.getContext("2d");
        if (snapCtx) {
          snapCtx.drawImage(target, 0, 0, clampedSize, clampedSize);
          const bitmap = snapshot.transferToImageBitmap();
          bitmapCache.set(cacheKey, { bitmap, width: clampedSize, height: clampedSize });
        }
      } else if (typeof document !== "undefined") {
        const snapshot = document.createElement("canvas");
        snapshot.width = clampedSize;
        snapshot.height = clampedSize;
        const snapCtx = snapshot.getContext("2d");
        if (snapCtx) {
          snapCtx.drawImage(target, 0, 0, clampedSize, clampedSize);
          bitmapCache.set(cacheKey, { bitmap: snapshot, width: clampedSize, height: clampedSize });
        }
      }
    }

    recordFrameDuration(now() - startMs);
    return true;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    bitmapCache.clear();
    if (surface && "removeEventListener" in surface) {
      surface.removeEventListener("webglcontextlost", handleContextLost);
      surface.removeEventListener("webglcontextrestored", handleContextRestored);
    }
    if (gl) {
      if (vao) gl.deleteVertexArray(vao);
      if (program) gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    surface = null;
    gl = null;
    program = null;
    vao = null;
    uniforms = null;
    tierListeners.clear();
  };

  return {
    getTier: () => {
      ensureInitialized();
      return tier;
    },
    getServerTier: () => "2.5d",
    subscribeTier: (listener) => {
      tierListeners.add(listener);
      return () => {
        tierListeners.delete(listener);
      };
    },
    getRendererName: () => {
      ensureInitialized();
      return rendererName;
    },
    renderToCanvas,
    recordFrameDuration,
    reportContextLost: () => handleContextLost(),
    reportContextRestored: () => handleContextRestored(),
    getCacheStats: () => bitmapCache.stats(),
    dispose,
  };
}

let sharedPool: Avatar3DRenderPool | null = null;

export function getSharedAvatar3DRenderPool(): Avatar3DRenderPool {
  if (!sharedPool) {
    sharedPool = createAvatar3DRenderPool();
  }
  return sharedPool;
}
