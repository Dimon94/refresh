export {
  createAvatar3DRenderPool,
  getSharedAvatar3DRenderPool,
  isSoftwareGlRenderer,
  type Avatar3DRenderParams,
  type Avatar3DRenderPool,
  type Avatar3DRenderPoolOptions,
  type Avatar3DRenderTier,
} from "./Avatar3DRenderPool";
export {
  AvatarBitmapCache,
  DEFAULT_AVATAR_BITMAP_CACHE_CAPACITY,
  buildAvatarBitmapCacheKey,
  type AvatarBitmapCacheEntry,
  type AvatarBitmapCacheStats,
} from "./AvatarBitmapCache";
export { BotAvatar25DSvg, type BotAvatar25DSvgProps } from "./BotAvatar25DSvg";
export {
  BotAvatar3DCanvas,
  getActiveAvatar3DRafCount,
  resolveAvatar3DPixelSize,
  type BotAvatar3DCanvasProps,
  type BotAvatar3DSize,
} from "./BotAvatar3DCanvas";
export { projectLocalPointToCanvas, resolveEyeContrastMode } from "./avatarFaceLayer";
export { AVATAR_SDF_FRAGMENT_SHADER, AVATAR_SDF_VERTEX_SHADER } from "./avatarSdfShader";
export { BotAvatarEyePicker, type BotAvatarEyePickerProps } from "./BotAvatarEyePicker";
