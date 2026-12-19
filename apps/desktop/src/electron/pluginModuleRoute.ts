import {
  REFRESH_DESKTOP_PLUGIN_MODULE_HEADER,
  REFRESH_DESKTOP_PLUGIN_MODULE_PATH,
} from "@t3tools/shared/refreshBrand";

export const DEFAULT_MAX_PLUGIN_MODULE_BYTES = 1024 * 1024;
const DEFAULT_MAX_PLUGIN_MODULE_ENTRIES = 64;
const DEFAULT_MAX_PLUGIN_MODULE_TOTAL_BYTES = 16 * 1024 * 1024;

export interface PluginModuleRouteOptions {
  readonly expectedOrigin: string;
  readonly maxModuleBytes?: number;
  readonly maxEntries?: number;
  readonly maxTotalBytes?: number;
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!request.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export function makePluginModuleRoute(options: PluginModuleRouteOptions) {
  const expectedUrl = new URL(options.expectedOrigin);
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_PLUGIN_MODULE_ENTRIES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_PLUGIN_MODULE_TOTAL_BYTES;
  const maxModuleBytes = Math.min(
    options.maxModuleBytes ?? DEFAULT_MAX_PLUGIN_MODULE_BYTES,
    maxTotalBytes,
  );
  const modules = new Map<string, Uint8Array<ArrayBuffer>>();
  let totalBytes = 0;

  return async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const isPostPath = url.pathname === REFRESH_DESKTOP_PLUGIN_MODULE_PATH;
    const isGetPath = url.pathname.startsWith(`${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}/`);
    if (!isPostPath && !isGetPath) return undefined;
    if (url.protocol !== expectedUrl.protocol || url.host !== expectedUrl.host) {
      return new Response(null, { status: 404 });
    }

    if (isPostPath && request.method === "POST") {
      const origin = request.headers.get("origin");
      const fetchSite = request.headers.get("sec-fetch-site");
      const moduleHeader = request.headers.get(REFRESH_DESKTOP_PLUGIN_MODULE_HEADER);
      const contentType = request.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      // Chromium sends no Origin/Sec-Fetch-Site for same-origin custom-scheme fetches,
      // so absence is the normal shape; a present value must still be correct. The
      // custom header is the CSRF proof — cross-site simple requests cannot set it.
      if (
        (origin !== null && origin !== options.expectedOrigin) ||
        (fetchSite !== null && fetchSite !== "same-origin") ||
        moduleHeader !== "1" ||
        contentType !== "text/javascript"
      ) {
        await request.body?.cancel().catch(() => {});
        return new Response(null, { status: 403 });
      }

      const contentLengthHeader = request.headers.get("content-length");
      if (contentLengthHeader !== null) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > maxModuleBytes) {
          await request.body?.cancel().catch(() => {});
          return new Response(null, { status: 413 });
        }
      }

      const source = await readBodyWithLimit(request, maxModuleBytes);
      if (source === null) {
        return new Response(null, { status: 413 });
      }

      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", source));
      const digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
      const existing = modules.get(digest);
      if (existing !== undefined) {
        modules.delete(digest);
        modules.set(digest, existing);
      } else {
        while (modules.size >= maxEntries || totalBytes + source.byteLength > maxTotalBytes) {
          const oldest = modules.entries().next().value;
          if (!oldest) break;
          modules.delete(oldest[0]);
          totalBytes -= oldest[1].byteLength;
        }
        modules.set(digest, source);
        totalBytes += source.byteLength;
      }
      return new Response(`${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}/${digest}.js`, { status: 201 });
    }

    if (!isGetPath) return undefined;
    const digest = url.pathname.slice(REFRESH_DESKTOP_PLUGIN_MODULE_PATH.length + 1, -3);
    const source = modules.get(digest);
    if (request.method !== "GET" || !url.pathname.endsWith(".js") || source === undefined) {
      return new Response(null, { status: 404 });
    }
    modules.delete(digest);
    modules.set(digest, source);
    return new Response(source, { headers: { "content-type": "text/javascript" } });
  };
}
