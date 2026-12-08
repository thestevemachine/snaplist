import { createHash } from "node:crypto";
import { boundedFetch } from "../network";
export function checkedImageUrl(value: string) {
  const u = new URL(value);
  const modern = /^\/images\/[a-zA-Z0-9_.$~\/-]+$/.test(u.pathname);
  const legacy =
    /^\/00\/s\/[a-zA-Z0-9_=+-]{1,80}\/z\/[a-zA-Z0-9_~\/-]{1,100}\/\$_\d+\.(?:jpe?g|png|webp)$/i.test(
      u.pathname,
    );
  const keys = [...u.searchParams.keys()];
  const queryAllowed =
    keys.length === 0 ||
    (keys.length === 1 &&
      keys[0] === "set_id" &&
      /^[0-9a-f]{1,32}$/i.test(u.searchParams.get("set_id") ?? ""));
  if (
    u.protocol !== "https:" ||
    u.hostname !== "i.ebayimg.com" ||
    u.port ||
    u.username ||
    u.password ||
    u.hash ||
    !queryAllowed ||
    (!modern && !legacy)
  )
    throw Error("Bild-URL nicht zugelassen.");
  return u;
}

function largestRenditionUrl(value: string) {
  const url = checkedImageUrl(value);
  // GetItem may return either a small modern s-l* rendition or a legacy
  // FullURL ending in $_1/$_12. Request eBay's largest/zoom rendition before
  // downloading the immutable backup; changing only the later EPS URL cannot
  // restore pixels already lost by downloading a preview.
  url.pathname = url.pathname.replace(
    /\/s-l\d+(?=(-\d+)?\.(?:jpe?g|png|webp)$)/i,
    "/s-l1600",
  );
  url.pathname = url.pathname.replace(/_\d+(?=\.(?:jpe?g|png|webp)$)/i, "_57");
  return url;
}

export async function fetchImage(url: string) {
  const largest = largestRenditionUrl(url);
  const original = checkedImageUrl(url);
  let response = await boundedFetch(largest, {
    redirect: "error",
    cache: "no-store",
  });
  // A transformed rendition can be unavailable for an older listing. In that
  // case, try the URL eBay returned, but only after requesting the max variant.
  if (
    !response.ok &&
    largest.href !== original.href &&
    [400, 404, 410].includes(response.status)
  ) {
    await response.body?.cancel();
    response = await boundedFetch(original, {
      redirect: "error",
      cache: "no-store",
    });
  }
  const mime = response.headers.get("content-type")?.split(";")[0];
  if (
    !response.ok ||
    !["image/jpeg", "image/png", "image/webp"].includes(mime ?? "") ||
    !response.body
  )
    throw Error("Bild nicht sicher abrufbar.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 20 * 1024 * 1024) throw Error("Bild zu groß.");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel();
  }
  const data = Buffer.concat(chunks);
  if (data.length < 12) throw Error("Bilddatei unvollständig.");
  const valid =
    mime === "image/jpeg"
      ? data[0] === 255 && data[1] === 216
      : mime === "image/png"
        ? data
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : data.subarray(0, 4).toString() === "RIFF" &&
          data.subarray(8, 12).toString() === "WEBP";
  if (!valid) throw Error("Bildformat widersprüchlich.");
  return {
    data,
    mime: mime!,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

// Exact fingerprint of eBay's generic "image unavailable" icon. It is not a
// product photograph, even when eBay serves it with HTTP 200 from a zoom URL.
const unavailableImageSha256 = "a567462f4edd496bdf5cd00da5bbde64131c283e3cf396bfd58c0fac26b13d9a";
export async function publishableImages<T extends { mediaType: string; data: string }>(images: T[]) {
  const sharp = (await import("sharp")).default;
  const usable: T[] = [], omitted: number[] = [];
  for (const [index, image] of images.entries()) {
    const bytes = Buffer.from(image.data, "base64");
    if (createHash("sha256").update(bytes).digest("hex") === unavailableImageSha256) {
      omitted.push(index + 1);
      continue;
    }
    const { width, height } = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata();
    if (!width || !height || Math.max(width, height) < 500)
      throw Error(`Originalfoto ${index + 1} hat keine ausreichende Auflösung (${width ?? 0} × ${height ?? 0} px). Ein großes Originalfoto wird benötigt; das Bild wird nicht hochskaliert.`);
    usable.push(image);
  }
  if (!usable.length) throw Error("Keine verfügbaren großen Originalfotos gefunden. Das Originalangebot bleibt erhalten.");
  return { images: usable, omitted };
}
