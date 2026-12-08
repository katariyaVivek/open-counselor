import {
  bytesToBase64,
  formatBytes,
  MEDIA_LIMITS,
  MEDIA_TYPES,
  parseDataUrl,
  sniffImage,
  base64ToBytes,
  type MediaType,
  type PackMedia,
} from "@open-counselor/core";
import { z } from "zod";

/**
 * Images a seeker attaches to a pack arrive as base64 data or as an https URL
 * the hub fetches once. Either way they end up as base64 in the pack, checked
 * by checkPack like the rest of it; URLs are recorded without their query
 * string, which often holds a signature.
 */

export const FETCH_TIMEOUT_MS = 15_000;

export const mediaSchema = z
  .array(
    z.object({
      name: z.string().max(120).optional().describe('File name counselors cite, e.g. "login-error.png". Defaults to the URL\'s file name.'),
      data: z
        .string()
        .max(Math.ceil(MEDIA_LIMITS.bytes / 3) * 4 + 200)
        .optional()
        .describe("The image as base64 (a data: URL also works). Costs about 4 characters per 3 bytes, and a call carries at most 4 MB: prefer url for large images."),
      url: z.string().url().max(2_000).optional().describe("An https URL the hub fetches the image from once, e.g. a CI artifact or an uploaded screenshot."),
      mime_type: z.enum(MEDIA_TYPES).optional().describe("Detected from the data when omitted."),
      caption: z.string().max(MEDIA_LIMITS.captionChars).optional().describe("What it shows and why it matters, e.g. \"the 403 page after login, Safari 19\"."),
    }),
  )
  .max(MEDIA_LIMITS.items)
  .optional();

export type MediaInput = NonNullable<z.infer<typeof mediaSchema>>[number];

const EXT: Record<MediaType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

function typeOf(declared: string | undefined, data: string): string {
  if (declared) return declared;
  try {
    return sniffImage(base64ToBytes(data.slice(0, 24))) ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function fetchImage(url: URL, fetchImpl: typeof fetch): Promise<{ data: string; mimeType: string } | { error: string }> {
  let res: Response;
  try {
    res = await fetchImpl(url.toString(), { redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: MEDIA_TYPES.join(", ") } });
  } catch (err) {
    return { error: err instanceof Error && err.name === "TimeoutError" ? `no answer within ${FETCH_TIMEOUT_MS / 1000}s` : "the request failed" };
  }
  if (!res.ok) return { error: `HTTP ${res.status}` };
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MEDIA_LIMITS.bytes) return { error: `it is ${formatBytes(declared)}; at most ${formatBytes(MEDIA_LIMITS.bytes)}` };
  const reader = res.body?.getReader();
  if (!reader) return { error: "the response was empty" };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MEDIA_LIMITS.bytes) {
      await reader.cancel();
      return { error: `it is over ${formatBytes(MEDIA_LIMITS.bytes)}` };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  const type = sniffImage(bytes) ?? (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  return { data: bytesToBase64(bytes), mimeType: type || "unknown" };
}

/**
 * Turns the seeker's media entries into pack media: decodes data URLs, fetches
 * URLs, and names unnamed images. Problems come back as issues, like the
 * rest of a pack's; checkPack then checks types, sizes and signatures.
 */
export async function resolveMedia(items: MediaInput[], fetchImpl: typeof fetch = fetch): Promise<{ media: PackMedia[]; issues: string[] }> {
  const issues: string[] = [];
  const resolved = await Promise.all(
    items.map(async (item, i): Promise<PackMedia | null> => {
      const label = `image ${i + 1}${item.name ? ` (${item.name.slice(0, 60)})` : ""}`;
      if (!!item.data === !!item.url) {
        issues.push(`${label}: give either data or url, not ${item.data ? "both" : "neither"}.`);
        return null;
      }
      let data: string;
      let mimeType: string;
      let source: string | undefined;
      let urlName: string | undefined;
      if (item.data) {
        const parsed = parseDataUrl(item.data);
        data = (parsed?.data ?? item.data).replace(/\s+/g, "");
        mimeType = typeOf(item.mime_type ?? parsed?.mimeType, data);
      } else {
        const url = new URL(item.url!);
        if (url.protocol !== "https:") {
          issues.push(`${label}: url must be https.`);
          return null;
        }
        const got = await fetchImage(url, fetchImpl);
        if ("error" in got) {
          issues.push(`${label}: couldn't fetch it from ${url.host}: ${got.error}. Send the image as data instead, or a URL the hub can reach.`);
          return null;
        }
        data = got.data;
        mimeType = item.mime_type ?? got.mimeType;
        source = `${url.origin}${url.pathname}`;
        urlName = decodeURIComponent(url.pathname.split("/").pop() ?? "").replace(/[^A-Za-z0-9._@+\- ()[\]]/g, "_").slice(0, 120) || undefined;
      }
      const type = mimeType as MediaType;
      const name = item.name?.trim() || urlName || `image-${i + 1}.${EXT[type] ?? "img"}`;
      return { name, mimeType: type, data, ...(item.caption ? { caption: item.caption } : {}), ...(source ? { source } : {}) };
    }),
  );
  return { media: resolved.filter((m): m is PackMedia => m !== null), issues };
}
