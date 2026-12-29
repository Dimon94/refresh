// 64-slot LRU static bitmap cache for idle/small 3D bot avatars (0 rAF / 0 GPU on hit).

export interface AvatarBitmapCacheEntry {
  readonly bitmap: ImageBitmap | HTMLCanvasElement;
  readonly width: number;
  readonly height: number;
}

export interface AvatarBitmapCacheStats {
  readonly size: number;
  readonly capacity: number;
  readonly hits: number;
  readonly misses: number;
}

export const DEFAULT_AVATAR_BITMAP_CACHE_CAPACITY = 64;

function closeBitmapIfNeeded(entry: AvatarBitmapCacheEntry): void {
  if (typeof ImageBitmap !== "undefined" && entry.bitmap instanceof ImageBitmap) {
    entry.bitmap.close();
  }
}

export class AvatarBitmapCache {
  readonly #capacity: number;
  readonly #entries = new Map<string, AvatarBitmapCacheEntry>();
  #hits = 0;
  #misses = 0;

  constructor(capacity = DEFAULT_AVATAR_BITMAP_CACHE_CAPACITY) {
    this.#capacity = Math.max(1, capacity);
  }

  get(key: string): AvatarBitmapCacheEntry | undefined {
    const existing = this.#entries.get(key);
    if (!existing) {
      this.#misses += 1;
      return undefined;
    }
    // Promote to MRU tail.
    this.#entries.delete(key);
    this.#entries.set(key, existing);
    this.#hits += 1;
    return existing;
  }

  set(key: string, entry: AvatarBitmapCacheEntry): void {
    const existing = this.#entries.get(key);
    if (existing) {
      if (existing.bitmap !== entry.bitmap) {
        closeBitmapIfNeeded(existing);
      }
      this.#entries.delete(key);
    }
    this.#entries.set(key, entry);
    while (this.#entries.size > this.#capacity) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#entries.get(oldestKey);
      this.#entries.delete(oldestKey);
      if (oldest) closeBitmapIfNeeded(oldest);
    }
  }

  clear(): void {
    for (const entry of this.#entries.values()) {
      closeBitmapIfNeeded(entry);
    }
    this.#entries.clear();
  }

  stats(): AvatarBitmapCacheStats {
    return {
      size: this.#entries.size,
      capacity: this.#capacity,
      hits: this.#hits,
      misses: this.#misses,
    };
  }
}

export function buildAvatarBitmapCacheKey(params: {
  readonly shape: string;
  readonly material: string;
  readonly colorHex: string;
  readonly pixelSize: number;
  readonly showShadow: boolean;
  readonly activityState: string;
  readonly eyes?: string | undefined;
  readonly accessory?: string | undefined;
  readonly expression?: string | undefined;
}): string {
  return `${params.shape}|${params.material}|${params.colorHex}|${params.pixelSize}|${params.showShadow ? "s" : "n"}|${params.activityState}|${params.eyes ?? "dot"}|${params.accessory ?? "none"}|${params.expression ?? "normal"}`;
}
