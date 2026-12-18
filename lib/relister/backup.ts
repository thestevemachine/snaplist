import { createHash } from "node:crypto";
import { fetchImage } from "./images";
import { digest } from "./engine";
import { exclusions, type Listing, type Payload, type Backup } from "./domain";
export interface BackupStorage {
  put(path: string, bytes: Buffer, mime: string): Promise<void>;
  get(path: string, options?: { fresh?: boolean }): Promise<Buffer>;
}
// Injectable storage enables the same byte-integrity checks in isolated tests
// and the protected production bucket, without ever exposing signed URLs.
export async function secureBackup(
  input: {
    account: string;
    rowId: string;
    seller: string;
    listing: Listing;
    payload: Payload;
    targetCents: number;
    settingsSnapshot?: Record<string, unknown>;
  },
  store: BackupStorage,
  download = fetchImage,
): Promise<Backup> {
  if (
    !/^[a-zA-Z0-9-]{1,80}$/.test(input.account) ||
    !/^[a-zA-Z0-9-]{1,80}$/.test(input.rowId)
  )
    throw Error("Ungültiger Sicherungsnamensraum.");
  const reasons = exclusions(input.listing, input.seller, input.targetCents);
  if (reasons.length) throw Error(reasons.join("; "));
  const urls = input.payload.PictureDetails.PictureURL;
  if (!urls.length || urls.length > 24)
    throw Error("Bilder fehlen oder Anzahl nicht unterstützt.");
  const images: Backup["images"] = [];
  for (let index = 0; index < urls.length; index++) {
    const image = await download(urls[index]);
    const path = `${input.account}/${input.rowId}/image-${index}`;
    await store.put(path, image.data, image.mime);
    const saved = await store.get(path);
    const hash = createHash("sha256").update(saved).digest("hex");
    if (saved.length !== image.data.length || hash !== image.sha256)
      throw Error(
        "Gesicherte Bilddatei stimmt nicht mit dem Original überein.",
      );
    images.push({ path, sha256: hash, bytes: saved.length, mime: image.mime });
  }
  const backup: Backup = {
    version: 1,
    listing: structuredClone(input.listing),
    payload: structuredClone(input.payload),
    images,
    createdAt: new Date().toISOString(),
    digest: "",
    ...(input.settingsSnapshot
      ? { settingsSnapshot: structuredClone(input.settingsSnapshot) }
      : {}),
  };
  backup.digest = digest(backup);
  const bytes = Buffer.from(JSON.stringify(backup));
  const path = `${input.account}/${input.rowId}/backup.json`;
  await store.put(path, bytes, "application/json");
  if (!(await store.get(path)).equals(bytes))
    throw Error("Datensicherung nicht verifiziert.");
  return backup;
}
function canonical(value: any): any {
  return Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, canonical(value[k])]),
        )
      : value;
}
export async function restoreImages(backup: Backup, store: BackupStorage) {
  const first = backup.images[0]?.path;
  if (typeof first !== "string" || !first.endsWith("/image-0"))
    throw Error("Datensicherung beschädigt oder unvollständig.");
  let original: Backup;
  try {
    original = JSON.parse(
      (
        await store.get(first.slice(0, -"image-0".length) + "backup.json")
      ).toString("utf8"),
    );
  } catch {
    throw Error("Datensicherung nicht lesbar.");
  }
  // PostgreSQL JSONB reorders keys. Verify the immutable original manifest,
  // then compare normalized values, retaining the exact image-array order.
  if (
    digest({ ...original, digest: "" }) !== original.digest ||
    digest(canonical(original)) !== digest(canonical(backup))
  )
    throw Error("Datensicherung beschädigt oder verändert.");
  const images = [];
  for (const image of backup.images) {
    const bytes = await store.get(image.path);
    if (
      bytes.length !== image.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== image.sha256
    )
      throw Error("Bildsicherung beschädigt oder unvollständig.");
    images.push({ mediaType: image.mime, data: bytes.toString("base64") });
  }
  return images;
}

// A second independent manifest holds the exact outgoing request and original
// data even if the job document becomes unavailable. Read it and every photo
// back immediately before End. Any storage error leaves the original untouched.
export async function secureRecoveryPackage(
  row: import("./domain").Row,
  job: import("./domain").Job,
  store: BackupStorage,
) {
  if (!row.backup || !row.outgoing || job.account !== row.backup.images[0]?.path.split("/")[0] ||
      row.backup.listing.id !== row.listing.id || row.backup.listing.seller !== job.seller ||
      !/^[A-F0-9]{32}$/.test(row.uuid)) throw Error("Wiederherstellungssicherung unvollständig.");
  await restoreImages(row.backup, { ...store, get: (path) => store.get(path, { fresh: true }) });
  const directory = row.backup.images[0].path.slice(0, -"image-0".length);
  const path = `${directory}recovery-${row.uuid}.json`;
  const bytes = Buffer.from(JSON.stringify(canonical({ version: 1, jobId: job.id,
    account: job.account, seller: job.seller, rowId: row.id, oldId: row.listing.id,
    uuid: row.uuid, targetCents: row.targetCents, backup: row.backup, outgoing: row.outgoing })));
  await store.put(path, bytes, "application/json");
  if (!(await store.get(path)).equals(bytes)) throw Error("Wiederherstellungssicherung nicht lesbar oder verändert.");
  return { path, sha256: createHash("sha256").update(bytes).digest("hex"), verifiedAt: new Date().toISOString() };
}
