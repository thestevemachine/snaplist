"use client";
import { canRegroup, splitDraftGroup, confirmUnassigned } from "@/lib/regroup";
import {measureLocal} from "@/lib/cv-client";
import {cvCandidate} from "@/lib/cv-queue";
import {cvKey,keepCvMeasurement} from "@/lib/cv-measurement";
import {frontMeasurementFields} from "@/lib/front-measurement-fields";
import {workspaceStorageKey} from "@/lib/workspace-scope";
import {assignPhotoSkus} from "@/lib/sku-photo-markers";
import {publicationSpecifics} from "@/lib/publication-specifics";
import {UploadQuote} from "./UploadQuote";
import {AccountSettings} from "./AccountSettings";
import { materialTitleIssues } from "@/lib/eyewear-inscriptions";
import { withSunglassesWidth } from "@/lib/front-measurements";
import { DEFAULT_AI_MODEL } from "@/lib/ai-defaults";
import { AiUsageSummary } from "./AiUsageSummary";
import { analysisImages } from "@/lib/analysis-images";
import type { AiUsage } from "@/lib/ai-usage";
import { usageTotals } from "@/lib/ai-costs";
import { withPublicationIdentity } from "@/lib/publication-identity";
import { migrateContentGroup } from "@/lib/listing-content-rules";
import { CATEGORY_FIELDS_VERSION } from "@/lib/ebay/category-fields";
import { applyBatchSkus, batchSkuSuggestion, rememberBatchSku } from "@/lib/batch-sku";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isGlasses, GLASSES_RULES_VERSION } from "@/lib/glasses-rules";
import { isSunglasses } from "@/lib/category-selection";
import { runBatch, type QueueProgress } from "@/lib/batch-queue";
import {
  loadDraft,
  saveDraft,
  savePhoto,
  loadPhoto,
  lightPhoto,
  clearDraft,
} from "@/lib/draft-store";
import { processFiles } from "@/lib/intake";
import { draftIssues } from "@/lib/client-review";
import { apiPost } from "@/lib/api-client";
import { getAnalysisModel, getSortModel } from "@/lib/model-preferences";
import { resizeImage } from "@/lib/resize";
import { chunkImagesForUpload } from "@/lib/uploadBatches";
import { ShopSettings } from "./ShopSettings";
import { loadAccountOptions } from "@/lib/account-options-client";
import {
  applyShopListing,
  applyShopGroup,
  readShopPreferences,
  validPolicyDefaults,
} from "@/lib/shop-preferences";
import { EbayConnect } from "./EbayConnect";
import { ModelSelector } from "./ModelSelector";
import { ReviewBoard } from "./ReviewBoard";
import {detectWhiteSeparator, splitAtSeparators, splitForAi} from "@/lib/photo-separators";
import { CameraCapture } from "./CameraCapture";
import { CloudBatch } from "./CloudBatch";
import { ListingsView } from "./ListingsView";
import type {
  AnalyzeResponse,
  CompsSummary,
  ItemGroup,
  ListingResult,
  Photo,
  SortResponse,
} from "@/lib/types";

type Step = "upload" | "review" | "listings";
// Big batches are sorted in chunks of SORT_CHUNK photos per request — each
// chunk's thumbnail payload stays under Vercel's 4.5 MB body limit — then
// reviewed together; items crossing a chunk boundary may need manual merging.
const MAX_PHOTOS = 1000;
const SORT_CHUNK = 100;
const WRITE_CONCURRENCY = 3;
// eBay accepts at most 24 photos per listing. They ship to eBay in small
// batches (lib/uploadBatches.ts) before publish, so no single request ever
// nears Vercel's 4.5 MB body limit.
const MAX_PUBLISH_PHOTOS = 24;
// HTTP statuses worth waiting out and retrying: rate limits and transient
// platform errors.
const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `id-${Math.floor(performance.now() * 1000)}-${Math.random()}`;
}

// Parse a fetch response as JSON, but turn non-JSON error bodies (e.g. a 413
// "Request Entity Too Large" plain-text page) into a friendly message instead
// of a cryptic "Unexpected token" error. Callers pass a hint that fits their
// step — "sort fewer photos" advice on a posting error sent sellers down the
// wrong path.
async function readJson(
  res: Response,
  tooLargeHint = "Try again with fewer or smaller photos.",
): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    if (res.status === 413) {
      throw new Error(
        `That was too much photo data to send at once. ${tooLargeHint}`,
      );
    }
    throw new Error(
      text.trim().slice(0, 140) || `Request failed (${res.status}).`,
    );
  }
}

export default function Home() {
  function backToListing() {
    const id=publicationConfirmation?.id;
    setPublicationConfirmation(null);
    if(id) requestAnimationFrame(()=>{
      const toggle=document.getElementById(`expand-${id}`);
      if(toggle?.getAttribute("aria-expanded") === "false") toggle.click();
      toggle?.closest(".listing-card")?.scrollIntoView({behavior:"smooth",block:"start"});
    });
  }
  const [publicationConfirmation, setPublicationConfirmation] =
    useState<ItemGroup | null>(null);
  const publicationDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (publicationConfirmation) publicationDialog.current?.showModal();
    else publicationDialog.current?.close();
  }, [publicationConfirmation]);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [quoteRevision,setQuoteRevision]=useState(0);
  const [binPrefix, setBinPrefix] = useState("");
  const [step, setStep] = useState<Step>("upload");
  const [groups, setGroups] = useState<ItemGroup[]>([]);
  const [orphanIds, setOrphanIds] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sortUsage, setSortUsage] = useState<AiUsage[]>([]);
  const [sorting, setSorting] = useState(false);
  const [sortProgress, setSortProgress] = useState<string | null>(null);
  // Where bin lettering starts — continues after SKUs already on eBay, so a
  // second batch from bin K31 gets K31-N… instead of colliding with K31-A.
  const [skuStart, setSkuStart] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [ebayConnected, setEbayConnected] = useState(false);
  const [restored, setRestored] = useState(false);
  const [saveStatus, setSaveStatus] = useState("Loading saved work…");
  const [readOnly, setReadOnly] = useState(false);
  const inFlight = useRef(new Set<string>());
  const queueBusy = useRef(false);
  const queuePause = useRef(false);
  const queueIds = useRef<string[]>([]);
  const [queue, setQueue] = useState<
    | (QueueProgress & {
        kind: "write" | "post";
        running: boolean;
        paused: boolean;
      })
    | null
  >(null);
  async function startQueue(
    ids: string[],
    kind: "write" | "post",
    worker: (id: string) => Promise<void>,
  ) {
    if (queueBusy.current || !ids.length) return;
    queueBusy.current = true;
    queueIds.current = ids;
    queuePause.current = false;
    try {
      await runBatch(ids, kind === "write" ? WRITE_CONCURRENCY : 2, worker, {
        paused: () => queuePause.current,
        progress: (p) =>
          setQueue({ ...p, kind, running: true, paused: queuePause.current }),
      });
    } finally {
      queueBusy.current = false;
      setQueue(
        (q) => q && { ...q, running: false, paused: queuePause.current },
      );
    }
  }
  const inputRef = useRef<HTMLInputElement>(null);
  const importing = useRef(false);
  const [importProgress, setImportProgress] = useState("");

  const photoMap = useMemo(() => {
    const m = new Map<string, Photo>();
    photos.forEach((p) => m.set(p.id, p));
    return m;
  }, [photos]);
  const photoById = useCallback((id: string) => photoMap.get(id), [photoMap]);

  useEffect(() => {
    let active = true;
    let release: () => void = () => {};
    const restore = async () => {
      try {
        const d = await loadDraft(true);
        if (d && active) {
          setPhotos(d.photos);
          // Migrate before automatic preparation captures the listing snapshot.
          setGroups(d.groups.map(migrateContentGroup));
          setSortUsage(d.sortUsage ?? []);
          setOrphanIds(d.orphanIds);
          setBinPrefix(d.binPrefix);
          setSkuStart(d.skuStart);
          setStep(d.step);
        }
      } catch (e) {
        if (active) {
          setError((e as Error).message);
          setSaveStatus(
            "Autosave unavailable — keep this tab open and export drafts.",
          );
        }
      } finally {
        if (active) setRestored(true);
      }
    };
    if (navigator.locks)
      void navigator.locks.request(
        workspaceStorageKey("listing-writer-workspace"),
        { ifAvailable: true },
        async (lock) => {
          if (!active) return;
          if (!lock) {
            setReadOnly(true);
            setRestored(true);
            return;
          }
          await restore();
          await new Promise<void>((resolve) => {
            release = resolve;
            if (!active) resolve();
          });
        },
      );
    else void restore();
    return () => {
      active = false;
      release();
    };
  }, []);
  // Mark changed work unsaved before paint; older save completions cannot clear it.
  useLayoutEffect(() => {
    if (!restored || readOnly) return;
    let current = true;
    setSaveStatus("Wird gespeichert…");
    const timer = setTimeout(() => {
      void saveDraft({
        version: 1,
        sortUsage,
        photos,
        groups,
        orphanIds,
        binPrefix,
        skuStart,
        step,
        updatedAt: Date.now(),
      })
        .then(() => {
          if (current) setSaveStatus("Auf diesem Gerät gespeichert");
        })
        .catch(() => {
          if (current)
            setSaveStatus(
              "Could not save — device storage may be full. Keep this tab open and export drafts.",
            );
        });
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [
    sortUsage,
    restored,
    readOnly,
    photos,
    groups,
    orphanIds,
    binPrefix,
    skuStart,
    step,
  ]);

  // Latest groups, readable inside async workers without stale closures.
  const groupsRef = useRef(groups);
  useEffect(() => {
    groupsRef.current = groups;
  }, [groups]);
  const cvMounted=useRef(false);
  useEffect(()=>{cvMounted.current=true;return ()=>{cvMounted.current=false}},[]);
  const cvRunning=useRef(false);
  const cvAttempts=useRef(new Set<string>());
  useEffect(()=>{
    if(!restored||readOnly||cvRunning.current)return;
    const group=groups.find(g=>{const c=cvCandidate(g);return c&&!cvAttempts.current.has(g.id+c.key)});
    if(!group)return;
    const candidate=cvCandidate(group)!;
    const account=workspaceStorageKey('cv');
    cvAttempts.current.add(group.id+candidate.key);cvRunning.current=true;
    void measureLocal(group,candidate.photoId,photoMap.get(candidate.photoId)).then(measurement=>{
      if(!cvMounted.current||workspaceStorageKey('cv')!==account)return;
      setGroups(prev=>prev.map(current=>{
        if(current.id!==group.id||!cvCandidate(current)||cvKey(current,current.listing!)!==candidate.key)return current;
        const listing={...current.listing!,frontMeasurement:measurement};
        return {...current,listing:{...listing,...frontMeasurementFields(listing,current.preparation?.aspects??[])}};
      }));
    }).catch(error=>{
      if(!cvMounted.current||workspaceStorageKey('cv')!==account)return;
      setGroups(prev=>prev.map(current=>current.id===group.id&&cvCandidate(current)?.key===candidate.key ? {...current,listing:{...current.listing!,frontMeasurement:{method:'opencv-boxing-v1',status:'unavailable',photoIndex:current.photoIds.indexOf(candidate.photoId)+1,reasons:['Lokale Messung fehlgeschlagen: '+(error instanceof Error?error.message:'Unbekannter Fehler.')]}}} : current));
    }).finally(()=>{
      cvRunning.current=false;
      if(cvMounted.current)setGroups(prev=>[...prev]);
    });
    // Completion checks the current draft and account before applying results.
  },[groups,restored,readOnly,photoMap]);

  useEffect(() => {
    if (!restored || readOnly) return;
    setGroups((prev) => {
      const next = prev.map(migrateContentGroup);
      return next.some((g, i) => g !== prev[i]) ? next : prev;
    });
  }, [restored, readOnly]);
  const automaticAttempts = useRef(new Set<string>());
  const automaticBusy = useRef(false);
  const [automaticPreparing, setAutomaticPreparing] = useState("");
  useEffect(() => {
    if (!restored || readOnly || !ebayConnected || automaticBusy.current)
      return;
    const g = groups.find(
      (g) =>
        g.listing &&
        isGlasses(g.listing) &&
        g.status === "done" &&
        g.postStatus !== "posted" &&
        g.postStatus !== "posting" &&
        !inFlight.current.has(g.id) &&
        !automaticAttempts.current.has(g.id) &&
        (!g.preparation ||
          (isSunglasses(g.listing) && !g.preparation.secondaryCategoryId) ||
          g.listing.glasses_rules_version !== GLASSES_RULES_VERSION ||
          g.listing.category_fields_version !== CATEGORY_FIELDS_VERSION),
    );
    if (!g?.listing) return;
    automaticAttempts.current.add(g.id);
    automaticBusy.current = true;
    setAutomaticPreparing(g.sku || g.name);
    const snapshot = g.listing;
    void (async () => {
      try {
        const response = await apiPost("/api/ebay/prepare", {
          listing: snapshot,
          enrich: false,
        });
        const result = await readJson(response);
        if (!result.ok)
          throw new Error(
            result.error || "Kategorie konnte nicht vorbereitet werden.",
          );
        setGroups((previous) =>
          previous.map((current) =>
            current.id !== g.id ||
            current.status !== "done" ||
            current.postStatus === "posted" ||
            current.postStatus === "posting"
              ? current
              : current.listing !== snapshot
                ? {
                    ...current,
                    preparationError:
                      "Deine Änderungen bleiben erhalten. Bitte die Kategorie in der Detailkarte erneut vorbereiten.",
                  }
                : {
                    ...current,
                    listing: result.listing,
                    preparation: result.preparation,
                    preparationError: undefined,
                    verificationMessage: undefined,
                  },
          ),
        );
      } catch (error) {
        setGroups((previous) =>
          previous.map((current) =>
            current.id === g.id &&
            current.listing === snapshot &&
            current.postStatus !== "posted" &&
            current.postStatus !== "posting"
              ? { ...current, preparationError: (error as Error).message }
              : current,
          ),
        );
      } finally {
        automaticBusy.current = false;
        setAutomaticPreparing("");
      }
    })();
  }, [groups, restored, readOnly, ebayConnected, automaticPreparing]);

  // Keep eBay connection status in sync (also after the connect bar updates).
  useEffect(() => {
    const check = () =>
      fetch("/api/ebay/status", { cache: "no-store" })
        .then((r) => r.json())
        .then((d) => setEbayConnected(Boolean(d.connected)))
        .catch(() => setEbayConnected(false));
    check();
    const onFocus = () => check();
    window.addEventListener("focus", onFocus);
    window.addEventListener("ebay-connection-changed", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("ebay-connection-changed", onFocus);
    };
  }, []);

  // ── Upload ──────────────────────────────────────────────
  const addFiles = useCallback(
    async (fileList: FileList | File[] | null) => {
      if (!fileList || fileList.length === 0 || importing.current) return [];
      setError(null);
      const files = Array.from(fileList)
        .filter((f) => f.type.startsWith("image/"))
        .sort((a, b) => a.name.localeCompare(b.name, "de", { numeric: true }));
      if (files.length === 0) {
        setError("Those didn't look like photos. Use JPG, PNG, or WebP.");
        return [];
      }
      importing.current = true;
      setQuoteRevision(n=>n+1);
      let processed = 0;
      setImportProgress(
        `Preparing 0 of ${Math.min(files.length, MAX_PHOTOS - photos.length)} photos…`,
      );
      try {
        const result = await processFiles(
          files,
          MAX_PHOTOS - photos.length,
          async (file) => {
            const resized = await resizeImage(file);
            const p = { id: newId(), ...resized, separator: await detectWhiteSeparator(resized.previewUrl) };
            await savePhoto(p);
            processed++;
            setImportProgress(`Prepared ${processed} photos…`);
            return lightPhoto(p);
          },
        );
        const resized = result.values;
        if (result.errors.length) setError(result.errors.join("; "));
        setPhotos((prev) => [...prev, ...resized].slice(0, MAX_PHOTOS));
        return resized;
      } catch (e) {
        setError((e as Error).message);
        return [];
      } finally {
        importing.current = false;
        setImportProgress("");
      }
    },
    [photos.length],
  );

  const removePhoto = (id: string) =>
    setPhotos((prev) => prev.filter((p) => p.id !== id));

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void addFiles(e.dataTransfer.files);
  };

  // ── Sort ────────────────────────────────────────────────
  const sort = async () => {
    if (photos.length === 0) return;
    setSorting(true);
    setError(null);
    try {
      const separators=new Set<string>();
      const skuMarkers=new Map<string,string>();
      // Scan the entire sequence first; a divider at a request boundary must
      // still end the previous item. Never fall back silently after a failed scan.
      for(let offset=0;offset<photos.length;offset+=20) {
        const chunk=photos.slice(offset,offset+20);
        setSortProgress(`KI prüft Trennbilder: Foto ${offset+1}–${offset+chunk.length} von ${photos.length}…`);
        const detailed=await Promise.all(chunk.map(async photo=>{const saved=await loadPhoto(photo.id);return {photoId:photo.id,mediaType:photo.mediaType,data:saved?.data || photo.data || photo.previewUrl.split(",")[1]};}));
        for(const batch of chunkImagesForUpload(detailed,3_200_000,20)) {
        const response=await apiPost("/api/sort",{action:"detect-separators",sortModel:getSortModel() ?? DEFAULT_AI_MODEL,
          images:batch.map(({mediaType,data})=>({mediaType,data}))});
        const detected=await readJson(response,"Trennbilderkennung fehlgeschlagen. Bitte erneut starten.");
        setSortUsage(prev=>[...prev,...(detected.usage ?? [])]);
        if(!detected.ok || !Array.isArray(detected.separatorIndices) || detected.separatorIndices.some((i:unknown)=>typeof i!=="number" || !Number.isInteger(i) || i<0 || i>=batch.length))
          throw new Error(detected.error || "Trennbilderkennung unvollständig. Es wird nicht ungeprüft weiter sortiert.");
        detected.separatorIndices.forEach((index:number)=>separators.add(batch[index].photoId));
        for(const marker of detected.skuMarkers ?? []) {
          if(!Number.isInteger(marker.photoIndex) || marker.photoIndex<0 || marker.photoIndex>=batch.length || !/^\d{1,20}(?:[-/]\d{1,20}){0,3}$/.test(marker.sku) || !detected.separatorIndices.includes(marker.photoIndex)) throw Error("SKU-Foto nicht eindeutig erkannt. Bitte prüfen.");
          skuMarkers.set(batch[marker.photoIndex].photoId,marker.sku);
        }
        }
      }
      const parts=splitForAi(photos,separators);
      const ordered=photos.map(photo=>({...photo,separator:separators.has(photo.id),skuMarker:skuMarkers.get(photo.id)}));
      setPhotos(ordered);
      const segments=parts.map(ids=>ids.map(id=>ordered.find(p=>p.id===id)!));
      if(!segments.length) throw new Error("Nur Trennbilder vorhanden. Bitte auch Brillenfotos hinzufügen.");
      // SKU is entered once, after the listing is written. Draft identity uses g.id.
      // Sort in chunks so each request's thumbnail payload stays small.
      type RawGroup = { name: string; photoIds: string[] };
      const chunkResults: RawGroup[][] = [];
      const orphanIdsAll: string[] = [];
      for (const segment of segments) for (let off = 0; off < segment.length; off += SORT_CHUNK) {
        const chunk = segment.slice(off, off + SORT_CHUNK);
        if (photos.length > SORT_CHUNK) {
          setSortProgress(
            `Sorting photos ${off + 1}–${off + chunk.length} of ${photos.length}…`,
          );
        }
        const res = await apiPost("/api/sort", {
          // Use the small thumbnail for sorting to keep the payload small.
          images: chunk.map((p) => ({
            mediaType: p.mediaType,
            data: p.previewUrl.split(",")[1],
          })),
          sortModel: getSortModel() ?? DEFAULT_AI_MODEL,
        });
        const data = (await readJson(
          res,
          "Try sorting fewer photos per batch.",
        )) as SortResponse;
        setSortUsage((prev) => [...prev, ...(data.usage ?? [])]);
        if (!data.ok || !data.groups) {
          throw new Error(data.error || "Could not sort the photos.");
        }
        const idxToId = (i: number) => chunk[i]?.id;
        chunkResults.push(
          data.groups
            .map((g) => ({
              name: g.name,
              photoIds: g.photoIndices.map(idxToId).filter(Boolean) as string[],
            }))
            .filter((g) => g.photoIds.length > 0),
        );
        orphanIdsAll.push(
          ...((data.orphanIndices ?? [])
            .map(idxToId)
            .filter(Boolean) as string[]),
        );
      }

      // Cross-chunk identity requires review; never join physical items from one thumbnail.
      const merged: RawGroup[] = chunkResults.flat();
      const assigned = new Set<string>();
      merged.forEach((g) => g.photoIds.forEach((id) => assigned.add(id)));
      orphanIdsAll.forEach((id) => assigned.add(id));
      // Any photo the sorter never placed shouldn't vanish — surface it.
      const leftover = ordered
        .filter((p) => !p.separator && !assigned.has(p.id))
        .map((p) => p.id);

      const nextGroups: ItemGroup[] = merged.map((g, i) => ({
        id: newId(),
        sku: "",
        name: g.name,
        photoIds: [...g.photoIds].sort(
          (a, b) =>
            photos.findIndex((p) => p.id === a) -
            photos.findIndex((p) => p.id === b),
        ),
        status: "idle",
      }));
      setGroups(assignPhotoSkus(nextGroups,ordered));
      setOrphanIds([...orphanIdsAll, ...leftover]);
      setStep("review");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSorting(false);
      setSortProgress(null);
    }
  };

  // ── Review edits ────────────────────────────────────────
  const rename = (groupId: string, name: string) =>
    setGroups((prev) =>
      prev.map((g) => (g.id === groupId ? { ...g, name } : g)),
    );

  const renameSku = (groupId: string, sku: string) =>
    setGroups((prev) =>
      prev.map((g) =>
        g.id === groupId &&
        !inFlight.current.has(g.id) &&
        g.postStatus !== "posting" &&
        g.postStatus !== "posted"
          ? {
              ...withPublicationIdentity(g),
              sku,
              verificationMessage: undefined,
            }
          : g,
      ),
    );

  const splitPhotos = (groupId: string, afterIndex: number) => {
    const current = groupsRef.current;
    const group = current.find((item) => item.id === groupId);
    if (!group || readOnly || queueBusy.current || inFlight.current.has(groupId) ||
        group.status === "writing" || group.postStatus === "posted" ||
        group.postStatus === "posting" || group.publicationAttemptSku ||
        (group.cloudBatchId && !group.listing && group.status !== "error") ||
        afterIndex < 0 || afterIndex >= group.photoIds.length - 1) return;
    const next = splitDraftGroup(current, groupId, afterIndex, newId());
    groupsRef.current = next;
    setGroups(next);
  };

  const movePhoto = (photoId: string, toGroupId: string | "orphans") => {
    const affected = groupsRef.current.filter(g=>g.photoIds.includes(photoId) || g.id===toGroupId);
    if(readOnly || queueBusy.current || affected.some(g=>!canRegroup(g) || inFlight.current.has(g.id)))return;
    setGroups((prev) =>
      prev.map((g) => {
        const nextIds =
          g.id === toGroupId
            ? g.photoIds.includes(photoId)
              ? g.photoIds
              : [...g.photoIds, photoId]
            : g.photoIds.filter((id) => id !== photoId);
        // A gained/lost photo invalidates an already-written listing — reset
        // it so "Write all listings" knows to redo this one (and only this one).
        const changed = nextIds.length !== g.photoIds.length;
        return {
          ...g,
          photoIds: nextIds,
          ...(changed
            ? {
                status: "idle" as const,
                listing: undefined,
                analysisPhotoIds: undefined,
                preparation: undefined,
                comps: undefined,
                imageUrls: undefined,
                uploadedPhotoIds: undefined,
              }
            : {}),
        };
      }),
    );
    setOrphanIds((prev) => {
      const without = prev.filter((id) => id !== photoId);
      return toGroupId === "orphans" ? [...without, photoId] : without;
    });
  };

  // Reorder photos within a group. The array order is the eBay photo order
  // (index 0 = cover/gallery image), so this is all that's needed — `writeGroup`
  // and `postGroup` re-derive their image order from `photoIds` at call time.
  const reorderPhoto = (
    groupId: string,
    fromIndex: number,
    toIndex: number,
  ) => {
    if (fromIndex === toIndex || readOnly || queueBusy.current || !groupsRef.current.some(g=>g.id===groupId && canRegroup(g) && !inFlight.current.has(g.id))) return;
    setGroups((prev) =>
      prev.map((g) => {
        if (g.id !== groupId) return g;
        if (
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= g.photoIds.length ||
          toIndex >= g.photoIds.length
        ) {
          return g;
        }
        const next = [...g.photoIds];
        const [moved] = next.splice(fromIndex, 1);
        next.splice(toIndex, 0, moved);
        return {
          ...g,
          photoIds: next,
          imageUrls: undefined,
          uploadedPhotoIds: undefined,
        };
      }),
    );
  };

  const deleteGroup = (groupId: string) =>
    setGroups((prev) => {
      const target = prev.find((g) => g.id === groupId);
      if(readOnly || queueBusy.current || (target && (!canRegroup(target) || inFlight.current.has(groupId))))return prev;
      if (target && target.photoIds.length > 0) {
        setOrphanIds((o) => [...o, ...target.photoIds]);
      }
      return prev.filter((g) => g.id !== groupId);
    });

  function confirmUnassignedPhotos(parts:string[][]) {
    if(readOnly || queueBusy.current || inFlight.current.size || sorting)
      throw Error("Bitte die laufende Bearbeitung abwarten.");
    if(parts.flat().some(id=>!photoMap.has(id) || photoMap.get(id)?.separator))
      throw Error("Ein Foto ist nicht verfügbar. Bitte die offenen Fotos erneut prüfen.");
    const result=confirmUnassigned(groupsRef.current,orphanIds,parts,newId);
    groupsRef.current=result.groups;
    setGroups(result.groups);
    setOrphanIds(result.orphanIds);
  }

  const addGroup = () =>
    setGroups((prev) => [
      ...prev,
      {
        id: newId(),
        sku: "",
        name: `new-item-${prev.length + 1}`,
        photoIds: [],
        status: "idle",
      },
    ]);

  // ── Write listings ──────────────────────────────────────
  const writeGroup = useCallback(
    async (groupId: string, confirmed = false, hint = "") => {
      // Snapshot this group's photos from the latest state (no stale closure).
      let group = groupsRef.current.find((g) => g.id === groupId);
      if (
        !group ||
        group.cloudBatchId ||
        group.postStatus === "posted" ||
        group.postStatus === "posting" ||
        group.publicationAttemptSku ||
        inFlight.current.has(groupId)
      )
        return;
      if (
        !confirmed &&
        (group.listing || group.usage?.length) &&
        !window.confirm(
          "Kostenpflichtige Neuanalyse starten? Der aktuelle Entwurf wird ersetzt. Für einen Vergleich ohne Überschreiben bitte Modelle vergleichen verwenden.",
        )
      )
        return;
      const selectedModel = getAnalysisModel() ?? DEFAULT_AI_MODEL;
      inFlight.current.add(groupId);
      const selectedPhotos = (group.analysisPhotoIds ?? group.photoIds)
        .map((id) => photoMap.get(id))
        .filter((p): p is Photo => Boolean(p) && p!.analysisSelected !== false);
      const imgs = analysisImages(selectedPhotos);
      setGroups((prev) =>
        prev.map((g) =>
          g.id === groupId
            ? {
                ...g,
                status: "writing",
                cameraDraft: g.cameraDraft ? "started" : undefined,
                error: undefined,
                verificationMessage: undefined,
                preparationError: undefined,
              }
            : g,
        ),
      );
      try {
        const res = await apiPost("/api/analyze", {
          profile: "auto",
          images: imgs,
          analysisModel: selectedModel,
          hint: hint.trim().slice(0, 500),
        });
        const data = (await readJson(res)) as AnalyzeResponse;
        if (!data.ok || !data.listing) {
          setGroups((prev) =>
            prev.map((g) =>
              g.id === groupId
                ? { ...g, usage: [...(g.usage ?? []), ...(data.usage ?? [])] }
                : g,
            ),
          );
          throw new Error(data.error || "Could not write this listing.");
        }
        const shopOptions = await loadAccountOptions();
        const shop = readShopPreferences(shopOptions?.sellerKey);
        const baseDescription = data.listing.description;
        data.listing = withSunglassesWidth(applyShopListing(data.listing, shop));
        const preservedCv=keepCvMeasurement(group.listing,data.listing,{...group,evidencePhotoIds:selectedPhotos.map(p=>p.id)});
        if(preservedCv)data.listing={...data.listing,frontMeasurement:preservedCv};
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? {
                  ...g,
                  status: "writing",
                  shopBaseDescription: baseDescription,
                  shipping: {
                    ...(shopOptions
                      ? validPolicyDefaults(shop, shopOptions)
                      : {}),
                    ...g.shipping,
                  },
                  listing: data.listing,
                  evidencePhotoIds: selectedPhotos.map((p) => p.id),
                  analysisModel: selectedModel,
                  usage: [...(g.usage ?? []), ...(data.usage ?? [])],
                  preparation: undefined,
                  comps: undefined,
                  compsStatus: "loading",
                }
              : g,
          ),
        );
        // Resolve final category/schema before review, never during publication.
        let researchListing = data.listing;
        try {
          const pr = await apiPost("/api/ebay/prepare", {
            listing: data.listing,
            analysisModel: selectedModel,
            images: imgs,
            enrich: true,
          });
          const pd = await readJson(pr);
          if (pd.ok) researchListing = pd.listing;
          setGroups((prev) =>
            prev.map((g) =>
              g.id === groupId
                ? pd.ok
                  ? {
                      ...g,
                      status: "done",
                      listing: pd.listing,
                      preparation: pd.preparation,
                      usage: [...(g.usage ?? []), ...(pd.usage ?? [])],
                    }
                  : {
                      ...g,
                      status: "done",
                      preparationError: pd.error,
                      usage: [...(g.usage ?? []), ...(pd.usage ?? [])],
                    }
                : g,
            ),
          );
        } catch (e) {
          setGroups((prev) =>
            prev.map((g) =>
              g.id === groupId
                ? {
                    ...g,
                    status: "done",
                    preparationError: (e as Error).message,
                  }
                : g,
            ),
          );
        }
        // Market price check — advisory and best-effort, so it runs in the
        // background and silently stays hidden if it can't answer.
        void (async () => {
          try {
            const res = await apiPost("/api/ebay/comps", {
              listing: researchListing,
            });
            const d = (await readJson(res)) as {
              ok?: boolean;
              comps?: CompsSummary;
            };
            if (d.ok && d.comps?.ok) {
              setGroups((prev) =>
                prev.map((g) =>
                  g.id === groupId && g.listing === researchListing
                    ? { ...g, comps: d.comps, compsStatus: "ready",
                        listing: d.comps?.recommendedPrice ? {...g.listing!, suggested_price: d.comps.recommendedPrice} : g.listing }
                    : g,
                ),
              );
            } else {
              setGroups((prev) =>
                prev.map((g) =>
                  g.id === groupId && g.listing === researchListing
                    ? { ...g, compsStatus: "unavailable" }
                    : g,
                ),
              );
            }
          } catch {
            setGroups((prev) =>
              prev.map((g) =>
                g.id === groupId && g.listing === researchListing
                  ? { ...g, compsStatus: "unavailable" }
                  : g,
              ),
            );
          }
        })();
      } catch (e) {
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? { ...g, status: "error", error: (e as Error).message }
              : g,
          ),
        );
      } finally {
        inFlight.current.delete(groupId);
      }
    },
    [photoMap],
  );

  const cameraWorkers = useRef(new Set<string>());
  const [cameraWorkerRevision, refreshCameraWorkers] = useState(0);
  useEffect(() => {
    if (!restored || readOnly) return;
    const slots = Math.max(0, 2 - cameraWorkers.current.size);
    const pending = groups.filter((group) =>
      group.cameraDraft === "queued" && group.status === "idle" &&
      !cameraWorkers.current.has(group.id) && !inFlight.current.has(group.id),
    ).slice(0, slots);
    for (const group of pending) {
      cameraWorkers.current.add(group.id);
      void writeGroup(group.id).finally(() => {
        cameraWorkers.current.delete(group.id);
        refreshCameraWorkers((revision) => revision + 1);
      });
    }
  }, [groups, restored, readOnly, writeGroup, cameraWorkerRevision]);

  const hasCameraDrafts = groups.some((group) => group.cameraDraft);
  const cameraAssignedPhotos = new Set(
    groups.filter((group) => group.cameraDraft).flatMap((group) => group.photoIds),
  );

  function finishCameraArticle(ids: string[]) {
    const assigned = new Set(groupsRef.current.flatMap((group) => group.photoIds));
    const photoIds = ids.filter((id) => photoMap.has(id) && !assigned.has(id));
    if (!photoIds.length) return false;
    const id = newId();
    setGroups((previous) => [...previous, {
      id, sku: "", name: `Brille ${previous.length + 1}`,
      photoIds, status: "idle", cameraDraft: "queued",
    }]);
    return true;
  }

  function openCameraDrafts() {
    if (!groupsRef.current.some((group) => group.cameraDraft)) return;
    const assigned = new Set(groupsRef.current.flatMap((group) => group.photoIds));
    setOrphanIds(photos.filter((photo) => !photo.separator && !assigned.has(photo.id)).map((photo) => photo.id));
    setStep("listings");
  }

  const reanalyzeAll = async () => {
    const ids = groupsRef.current
      .filter(
        (g) =>
          g.photoIds.length &&
          !g.cloudBatchId &&
          g.status !== "writing" &&
          g.postStatus !== "posted" &&
          g.postStatus !== "posting" &&
          !g.publicationAttemptSku,
      )
      .map((g) => g.id);
    if (
      !ids.length ||
      !window.confirm(
        `${ids.length} offene Brillen mit vorhandenen Fotos neu analysieren? Titel, Merkmale, Beschreibung und manuelle Änderungen daran werden ersetzt. SKU und Versandregeln bleiben erhalten. Es entstehen Analysekosten.`,
      )
    )
      return;
    await startQueue(ids, "write", (id) => writeGroup(id, true));
  };
  const writeAll = async () => {
    if(orphanIds.length){setStep("review");return;}
    // Only write listings that don't exist yet. Re-running everything after a
    // trip back to the review step re-billed the AI for unchanged listings
    // (issue #30) — groups whose photos changed are reset to "idle" by
    // movePhoto, so they (and only they) get rewritten here.
    const usable = groups
      .filter(
        (g) =>
          g.photoIds.length > 0 &&
          !g.cloudBatchId &&
          (g.status === "idle" || g.status === "error"),
      )
      .map((g) => g.id);
    setStep("listings");
    if (usable.length === 0) return;
    if (
      groups.some(
        (g) => usable.includes(g.id) && (g.listing || g.usage?.length),
      ) &&
      !window.confirm(
        `${usable.length} Entwürfe kostenpflichtig analysieren? Bereits vorhandene Entwürfe können ersetzt werden. Erfolgreiche fertige Angebote werden übersprungen.`,
      )
    )
      return;
    await startQueue(usable, "write", (id) => writeGroup(id, true));
  };

  const editGroup = (id: string, patch: Partial<ItemGroup>) =>
    setGroups((prev) =>
      prev.map((g) =>
        g.id === id ? { ...g, verificationMessage: undefined, ...patch } : g,
      ),
    );
  const editListing = (groupId: string, patch: Partial<ListingResult>) =>
    setGroups((prev) =>
      prev.map((g) =>
        g.id === groupId &&
        g.listing &&
        g.status !== "writing" &&
        g.postStatus !== "posted" &&
        g.postStatus !== "posting"
          ? {
              ...g,
              verificationMessage: undefined,
              listing: {
                ...g.listing,
                ...patch,
                ...(patch.title !== undefined && patch.title !== g.listing.title
                  ? { title_manually_edited: true }
                  : {}),
                ...(patch.size !== undefined
                  ? {
                      item_specifics: {
                        ...g.listing.item_specifics,
                        Size: patch.size,
                      },
                      evidence: {},
                    }
                  : {}),
              },
              comps: undefined,
              compsStatus: "stale",
            }
          : g,
      ),
    );

  const postGroup = useCallback(
    async (
      groupId: string,
      mode: "verify" | "publish" | "resolve" | "repair" = "publish",
      confirmedSnapshot?: string,
    ) => {
      const selectedGroup = groupsRef.current.find((g) => g.id === groupId);
      if (!selectedGroup) return;
      let group: ItemGroup = selectedGroup;
      if (
        !group ||
        !group.listing ||
        group.postStatus === "posted" ||
        inFlight.current.has(groupId)
      )
        return;
      if (mode === "resolve" || mode === "repair") {
        inFlight.current.add(groupId);
        const original = withPublicationIdentity(group);
        editGroup(groupId, { postStatus: "posting" });
        try {
          const res = await apiPost("/api/ebay/publication-status", {
            action: mode === "repair" ? "repair" : "inspect",
            sku: original.publicationAttemptSku || original.sku,
            publicationId: original.publicationId,
            draftId: original.id,
            conflictItemId: original.publicationConflict?.listingId,
            differentItem: mode === "repair",
          });
          const data = await readJson(res);
          if (!data.success)
            throw new Error(data.error || "Abgleich fehlgeschlagen.");
          let patch: Partial<ItemGroup> = {
            publicationId: original.publicationId,
            postStatus: undefined,
            postError: undefined,
          };
          if (mode === "repair") {
            patch = {
              ...patch,
              sku: data.sku,
              publicationId: data.publicationId,
              publicationAttemptSku: undefined,
              publicationConflict: undefined,
              publicationRepair: {
                previousId: original.publicationId!,
                previousSku: original.sku,
                conflictItemId: original.publicationConflict!.listingId,
                repairedAt: Date.now(),
              },
              verificationMessage: `Entwurf repariert und gespeichert. SKU: ${data.sku}. Fotos, Beschreibung, Merkmale und Preis bleiben erhalten. Noch nicht veröffentlicht.`,
            };
            if (data.listingId)
              patch = {
                ...patch,
                postStatus: "posted",
                listingId: data.listingId,
              };
          } else if (data.status === "published") {
            patch = {
              ...patch,
              postStatus: "posted",
              listingId: data.listingId,
              publicationConflict: undefined,
            };
          } else if (data.status === "conflict") {
            patch = {
              ...patch,
              publicationConflict: {
                listingId: data.listingId,
                sku: data.sku,
                title: data.title,
              },
              postStatus: "error",
              postError:
                "Diese SKU gehört bereits zu einem eBay-Angebot. Bitte die beiden Brillen vergleichen.",
            };
          } else if (data.status === "uncertain") {
            throw new Error(
              "Der alte Versuch ist nicht eindeutig geklärt. Bitte vorhandene eBay-Angebote prüfen; es wurde keine neue Kennung vergeben.",
            );
          } else {
            patch.verificationMessage =
              "Kein aktives Angebot mit dieser SKU gefunden. Die gespeicherte Veröffentlichungskennung bleibt erhalten.";
          }
          const nextGroups = groupsRef.current.map((g) =>
            g.id === groupId ? { ...g, ...patch } : g,
          );
          await saveDraft({
            version: 1,
            sortUsage,
            photos: [...photoMap.values()],
            groups: nextGroups,
            orphanIds,
            binPrefix,
            skuStart,
            step: "listings",
            updatedAt: Date.now(),
          });
          groupsRef.current = nextGroups;
          setGroups(nextGroups);
        } catch (error) {
          editGroup(groupId, {
            postStatus: "error",
            postError: (error as Error).message,
          });
        } finally {
          inFlight.current.delete(groupId);
        }
        return;
      }
      const issues = draftIssues(group);

      if (issues.length) {
        editGroup(groupId, {
          postStatus: "error",
          postError: issues.join("; "),
        });
        return;
      }
      if (mode === "publish" && confirmedSnapshot !== JSON.stringify(group)) {
        setPublicationConfirmation(group);
        return;
      }
      group = withPublicationIdentity(group);
      setPublicationConfirmation(null);
      inFlight.current.add(groupId);
      setGroups((prev) =>
        prev.map((g) =>
          g.id === groupId
            ? {
                ...g,
                postStatus: "posting",
                postError: undefined,
                verificationMessage: undefined,
              }
            : g,
        ),
      );
      try {
        // A changed display SKU must not hide an earlier successful request.
        // Resolve the original SKU first; never rotate the publication identity.
        if (
          group.publicationAttemptSku &&
          group.publicationAttemptSku !== group.sku
        ) {
          const response = await apiPost("/api/ebay/publication-status", {
            action: "inspect",
            sku: group.publicationAttemptSku,
            publicationId: group.publicationId,
          });
          const previous = await readJson(response);
          if (!previous.success)
            throw new Error(previous.error || "Statusabgleich fehlgeschlagen.");
          if (previous.status === "published") {
            editGroup(groupId, {
              sku: group.publicationAttemptSku,
              postStatus: "posted",
              listingId: previous.listingId,
              verificationMessage:
                "Dieses Angebot wurde bereits veröffentlicht. Die SKU bitte direkt bei eBay ändern.",
            });
            return;
          }
          if (previous.status !== "available") {
            throw new Error(
              "Der frühere Veröffentlichungsversuch ist noch nicht geklärt. Bitte Veröffentlichungsstatus abgleichen und gegebenenfalls den Entwurf reparieren. Deine eingegebene SKU bleibt gespeichert.",
            );
          }
        }
        const images = await Promise.all(
          group.photoIds.map(async (id) => {
            const p = (await loadPhoto(id)) ?? photoMap.get(id);
            if (!p)
              throw new Error(
                "A selected photo is missing from device storage. Add it again before posting.",
              );
            return { photoId:id, mediaType: p.mediaType, data: p.uploadData ?? p.data };
          }),
        );
        // 1. Ship the photos to eBay first, in batches small enough that no
        // single request can hit Vercel's 4.5 MB body limit — the old
        // all-in-one publish request 413-failed on photo-heavy listings.
        const alreadyUploaded =
          group.uploadedPhotoIds?.join(",") === group.photoIds.join(",")
            ? group.imageUrls
            : undefined;
        const uploadedPhotos={...group.photoUploadUrls};
        if(alreadyUploaded) group.photoIds.forEach((id,i)=>{uploadedPhotos[id]=alreadyUploaded[i];});
        const pendingImages=images.filter(image=>!uploadedPhotos[image.photoId]);
        let uploadedCount=images.length-pendingImages.length;
        for (const batch of chunkImagesForUpload(pendingImages)) {
          for (let attempt = 0; ; attempt++) {
            const res = await apiPost("/api/ebay/upload-photos", {sku:group.sku,images:batch,startIndex:uploadedCount});
            if (attempt < 2 && TRANSIENT_STATUSES.has(res.status)) {
              await sleep(res.status === 429 ? 65_000 : 8_000);continue;
            }
            const d = (await readJson(res)) as {ok?:boolean;error?:string;urls?:string[];results?:{url:string|null;error?:string}[]};
            if(!d.ok)throw new Error(d.error || "Fotos konnten nicht zu eBay hochgeladen werden.");
            const results:{url:string|null;error?:string}[]=Array.isArray(d.results) && d.results.length===batch.length ? d.results : batch.map((_,i)=>({url:d.urls?.length===batch.length ? d.urls[i] : null}));
            results.forEach((result,i)=>{if(result.url)uploadedPhotos[batch[i].photoId]=result.url;});
            const saved={...groupsRef.current.find(g=>g.id===groupId)!,photoUploadUrls:{...uploadedPhotos}};
            editGroup(groupId,{photoUploadUrls:{...uploadedPhotos}});
            await saveDraft({version:1,sortUsage,photos:[...photoMap.values()],groups:groupsRef.current.map(g=>g.id===groupId ? saved : g),orphanIds,binPrefix,skuStart,step:"listings",updatedAt:Date.now()});
            const failed=results.map((r,i)=>!r.url ? {index:group.photoIds.indexOf(batch[i].photoId)+1,error:r.error} : null).filter(Boolean);
            if(failed.length)throw new Error(`Foto ${failed.map(f=>f!.index).join(", ")}: ${failed.find(f=>f!.error)?.error || "Upload fehlgeschlagen."} Erfolgreiche Fotos sind gespeichert. Nichts veröffentlicht; bitte erneut versuchen.`);
            break;
          }
          uploadedCount+=batch.length;
        }
        const imageUrls=group.photoIds.map(id=>uploadedPhotos[id]).filter(Boolean);
        if (imageUrls.length === 0) {
          throw new Error("Could not upload any photos to eBay.");
        }
        if (imageUrls.length !== images.length)
          throw new Error("All selected photos must upload before posting.");
        const uploadWarnings: string[] = [];
        const uploaded = {
          ...group,
          photoUploadUrls:{...uploadedPhotos},
          imageUrls,
          uploadedPhotoIds: [...group.photoIds],
          postStatus: "posting" as const,
          publicationAttemptSku:
            mode === "publish" ? group.sku : group.publicationAttemptSku,
        };
        editGroup(groupId, uploaded);
        await saveDraft({
          version: 1,
          sortUsage,
          photos: [...photoMap.values()],
          groups: groupsRef.current.map((g) =>
            g.id === groupId ? uploaded : g,
          ),
          orphanIds,
          binPrefix,
          skuStart,
          step: "listings",
          updatedAt: Date.now(),
        });
        // 2. Publish with the eBay-hosted URLs (a few KB instead of megabytes).
        let data: {
          success: boolean;
          listingId?: string;
          error?: string;
          alreadyListed?: boolean;
          warnings?: string[];
          fees?: { name: string; amount: string; currency: string }[];
        } | null = null;
        let hadTransientRetry = false;
        for (let attempt = 0; ; attempt++) {
          const res = await apiPost(
            mode === "verify" ? "/api/ebay/verify" : "/api/ebay/publish",
            {
              confirmed: mode === "publish",
              publicationId: group.publicationId,
              sku: group.sku,
              listing: group.listing,
              imageUrls,
              shipping: group.shipping,
              review: group.preparation,
              expectedPhotoCount: group.photoIds.length,
            },
          );
          // Wait out rate limits / transient platform errors instead of dying
          // mid-batch with "try again later".
          if (
            mode === "verify" &&
            attempt < 2 &&
            TRANSIENT_STATUSES.has(res.status)
          ) {
            hadTransientRetry = true;
            await sleep(res.status === 429 ? 65_000 : 8_000);
            continue;
          }
          data = await readJson(res);
          break;
        }
        // A retried publish that finds the SKU already live means the earlier
        // attempt actually landed before the timeout — that's a success.
        if (
          data &&
          !data.success &&
          data.alreadyListed &&
          (hadTransientRetry || group.publicationAttemptSku === group.sku) &&
          data.listingId
        ) {
          data = { success: true, listingId: data.listingId };
        }
        if (!data?.success)
          throw new Error(data?.error || "eBay rejected the listing.");
        if (mode === "verify" && !data.listingId) {
          const fees = (data.fees ?? [])
            .filter((f) => Number(f.amount) > 0)
            .map((f) => `${f.name}: ${f.amount} ${f.currency}`)
            .join("; ");
          editGroup(groupId, {
            postStatus: undefined,
            verificationMessage: `eBay-Prüfung erfolgreich. Nicht veröffentlicht.${fees ? ` Geschätzte Gebühren: ${fees}.` : ""}${data.warnings?.length ? ` Hinweise: ${data.warnings.join("; ")}` : ""}`,
          });
          return;
        }
        const allWarnings = [...uploadWarnings, ...(data.warnings ?? [])];
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? {
                  ...g,
                  postStatus: "posted",
                  listingId: data!.listingId,
                  postWarnings: allWarnings.length ? allWarnings : undefined,
                }
              : g,
          ),
        );
      } catch (e) {
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? { ...g, postStatus: "error", postError: (e as Error).message }
              : g,
          ),
        );
      } finally {
        inFlight.current.delete(groupId);
      }
    },
    [photoMap, orphanIds, binPrefix, skuStart],
  );

  const saveCurrentDraft = async () => {
    if (readOnly || !restored)
      throw new Error(
        "Dieser Arbeitsbereich ist noch nicht zum Speichern bereit.",
      );
    await saveDraft({
      version: 1,
      sortUsage,
      photos,
      groups: groupsRef.current,
      orphanIds,
      binPrefix,
      skuStart,
      step,
      updatedAt: Date.now(),
    });
  };

  const postAll = async (_selected?: string[]) => {
    setError(
      "Für den ersten Test bitte genau eine Brille in der Detailansicht prüfen und einzeln veröffentlichen.",
    );
  };

  const hasWork = photos.length > 0 || groups.length > 0;
  const busy =
    sorting ||
    Boolean(queue?.running) ||
    groups.some((g) => g.status === "writing" || g.postStatus === "posting");
  async function startNewBatch() {
    const unposted = groups.filter(
      (g) => g.listing && g.postStatus !== "posted",
    ).length;
    const warning = unposted
      ? `${unposted} written listing${unposted === 1 ? " has" : "s have"} not been posted to eBay and will be deleted.\n\n`
      : "";
    if (
      !window.confirm(
        `${warning}Start a new batch? This clears every photo and draft saved on this device.`,
      )
    )
      return;
    try {
      await clearDraft();
      if (!batchSkuSuggestion()) {
        const numbered = groups.filter((group) => /\d$/.test(group.sku.trim()));
        const first = numbered[0];
        const last = numbered.at(-1);
        if (first && last) rememberBatchSku(groups[0].id, first.sku, last.sku);
      }
      setPhotos([]);
      setGroups([]);
      setSortUsage([]);
      setOrphanIds([]);
      setBinPrefix("");
      setSkuStart(0);
      setStep("upload");
      setQueue(null);
      setSortProgress(null);
      setError(null);
    } catch {
      setError(
        "Could not clear saved work. Close other lister tabs and try again.",
      );
    }
  }

  const usableGroups = useMemo(
    () => groups.filter((g) => g.photoIds.length > 0),
    [groups],
  );

  if (!restored)
    return <main className="wrap">Gespeicherte Arbeit wird geladen…</main>;
  if (readOnly)
    return (
      <main className="wrap">
        This workspace is already open in another tab. Close that tab and reload
        here to avoid conflicting edits.
      </main>
    );
  const settingsPanel=<>
      <ShopSettings
        groups={groups}
        disabled={
          readOnly ||
          !restored ||
          queueBusy.current ||
          inFlight.current.size > 0
        }
        onApply={(settings, options) => {
          if (readOnly || queueBusy.current || inFlight.current.size)
            throw new Error("Bitte laufende Verarbeitung abwarten.");
          const current = groupsRef.current;
          const next = current.map((g) => applyShopGroup(g, settings, options));
          setGroups(next);
          return next.filter((g, i) => g !== current[i]).length;
        }}
      />
      <AiUsageSummary
        rows={[
          ...sortUsage,
          ...groups.flatMap((g) => [
            ...(g.usage ?? []),
            ...(g.comparisons ?? []).flatMap((c) => c.usage),
          ]),
        ]}
        label="Fotoserie insgesamt · alle Modelle und Vergleiche"
      />
      <AiUsageSummary
        rows={sortUsage}
        label="Fotosortierung · gemeinsame Kosten"
      />
      {groups.length > 0 &&
        (sortUsage.length > 0 || groups.some((g) => g.usage?.length)) && (
          <p className="note">
            Durchschnitt je Brille inklusive gemeinsamer Sortierung, ohne
            Vergleiche: $
            {(
              usageTotals([
                ...sortUsage,
                ...groups.flatMap((g) => g.usage ?? []),
              ]).usd / groups.length
            ).toFixed(4)}
            . Die Zuordnung zur einzelnen Brille ist geschätzt; fehlende
            Nutzungsdaten sind nicht enthalten. USD, kein Eurobetrag.
          </p>
        )}
  </>;
  return (
    <main className="wrap">
      <div className="save-bar">
        <p role="status" className="workspace-save-status">{saveStatus}</p>
        {hasWork && (
          <button
            type="button"
            className="btn btn-ghost danger"
            onClick={startNewBatch}
            disabled={busy}
            title={
              busy ? "Bitte die laufende Verarbeitung abwarten" : undefined
            }
          >
            Neuen Stapel beginnen
          </button>
        )}
      </div>
      <header className="masthead">
        <span className="logo-mark" aria-hidden="true">
          🪄
        </span>
        <div>
          <h1>SNAPLIST</h1>
          <p>
            Fotos hochladen · Artikel sortieren · eBay-Angebote vorbereiten.
          </p>
        </div>
      </header>

      <AccountSettings />
      <EbayConnect />
      {automaticPreparing && (
        <p role="status">
          Deutsche Merkmale und Kategorien werden vorbereitet:{" "}
          {automaticPreparing}…
        </p>
      )}


      {step === "upload" && (
        <>
          <section className="panel quote-panel" aria-label="Spruch"><UploadQuote revision={quoteRevision}/></section>
          <section className="panel" aria-labelledby="upload-heading">
            <h2 id="upload-heading" className="section-label">
              1 · Fotos hinzufügen
            </h2>

            <div
              className={`dropzone${dragging ? " dragging" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => inputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ")
                  inputRef.current?.click();
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <span className="icon" aria-hidden="true">
                📸
              </span>
              <strong>Fotos auswählen oder hierher ziehen</strong>
              <span>
                Alle Artikel im Stapel · bis zu {MAX_PHOTOS} Fotos · JPG, PNG,
                WebP
              </span>
              <input
                ref={inputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(e) => void addFiles(e.target.files)}
              />
            </div>

            <CameraCapture
              remaining={MAX_PHOTOS - photos.length}
              disabled={sorting || Boolean(importProgress)}
              onCapture={async (file) => (await addFiles([file]))[0]?.id}
              onFinishArticle={finishCameraArticle}
              onClose={openCameraDrafts}
              draftProgress={hasCameraDrafts ? {
                ready: groups.filter((group) => group.cameraDraft && group.status === "done").length,
                total: groups.filter((group) => group.cameraDraft).length,
              } : undefined}
            />
            {photos.some(photo=>photo.separator) && <p className="separator-note">Trennbilder markiert: direkt aufteilen oder die KI innerhalb der Abschnitte sortieren lassen. Die KI behält Fotos mit Brille.</p>}
            {importProgress && <p aria-live="polite">{importProgress}</p>}
            {photos.length > 0 && (
              <div className="thumbs" aria-label="Ausgewählte Fotos">
                {photos.map((p) => (
                  <div className={`thumb${p.separator ? " separator-photo" : ""}`} key={p.id}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <button type="button" className="photo-separator-target" aria-pressed={Boolean(p.separator)}
                      aria-label={`Foto ${photos.indexOf(p)+1} ${p.separator ? "als normales Foto verwenden" : "als Trennbild markieren"}`}
                      disabled={cameraAssignedPhotos.has(p.id) || sorting || Boolean(importProgress)}
                      onClick={()=>setPhotos(prev=>prev.map(photo=>photo.id===p.id ? {...photo,separator:!photo.separator,separatorManual:true,skuMarker:undefined} : photo))}>
                      <img src={p.previewUrl} alt={p.separator ? "Trennbild" : ""} />
                    </button>
                    <button type="button" className="separator-toggle" aria-pressed={Boolean(p.separator)} disabled={cameraAssignedPhotos.has(p.id) || sorting || Boolean(importProgress)}
                      aria-label={p.separator ? "Trennbild als normales Foto verwenden" : "Als Trennbild markieren"}
                      onClick={()=>setPhotos(prev=>prev.map(photo=>photo.id===p.id ? {...photo,separator:!photo.separator,separatorManual:true,skuMarker:undefined} : photo))}>
                      {p.skuMarker ? `SKU ${p.skuMarker}` : p.separator ? "Trennbild" : "Trennen"}
                    </button>
                    <button
                      type="button"
                      aria-label="Foto entfernen"
                      disabled={cameraAssignedPhotos.has(p.id)}
                      onClick={() => removePhoto(p.id)}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div
              className="result-actions"
              style={{ borderTop: "none", paddingTop: 0 }}
            >
              <ModelSelector />
              {hasCameraDrafts ? (
                <button type="button" className="btn btn-primary" onClick={openCameraDrafts}>Zu den Entwürfen</button>
              ) : <>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={
                  !photos.length ||
                  sorting ||
                  Boolean(importProgress)
                }
                onClick={() => {
                  if(photos.some(photo=>photo.separator)) {
                    const parts=splitAtSeparators(photos);
                    if(!parts.length) {setError("Nur Trennbilder vorhanden.");return;}
                    setGroups(assignPhotoSkus(parts.map((photoIds,index)=>({id:newId(),sku:"",name:`Brille ${index+1}`,photoIds,status:"idle" as const})),photos));
                    setOrphanIds([]);setStep("review");return;
                  }
                  const id = newId();
                  setGroups([
                    {
                      id,
                      sku: "",
                      name: "Einzelner Artikel",
                      photoIds: photos.map((p) => p.id),
                      status: "idle",
                    },
                  ]);
                  setOrphanIds([]);
                  setStep("review");
                }}
              >
                {photos.some(photo=>photo.separator) ? "Fotos an Trennbildern aufteilen" : "Diese Fotos gehören zu einem Artikel"}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={sort}
                disabled={
                  photos.length === 0 || sorting || Boolean(importProgress)
                }
              >
                {sorting ? (
                  <>
                    <span className="spinner" aria-hidden="true" /> Sorting{" "}
                    {photos.length} photos…
                  </>
                ) : (
                  <>🔀 {photos.length || ""} Fotos mit KI sortieren</>
                )}
              </button>
              </>}
            </div>

            {error && (
              <p className="note note-error" role="alert">
                {error}
              </p>
            )}
          </section>

          {sorting && (
            <section className="panel">
              <div className="loading-card">
                <span className="spinner" aria-hidden="true" />
                <span>
                  {sortProgress ??
                    "Grouping photos by item, then double-checking for mixed-up or split items. This takes a little while for big batches."}
                </span>
              </div>
            </section>
          )}
        </>
      )}

      {step!=="listings" && settingsPanel}

      {(step === "review" || step === "listings") && (
        <CloudBatch
          groups={usableGroups}
          photos={photos}
          onResult={(id, patch) => {
            if (!patch.listing) {
              editGroup(id, patch);
              return;
            }
            void (async () => {
              try {
                const options = await loadAccountOptions();
                const current = groupsRef.current.find((g) => g.id === id);
                if (
                  !current ||
                  current.postStatus === "posted" ||
                  current.postStatus === "posting"
                )
                  return;
                editGroup(
                  id,
                  applyShopGroup(
                    {
                      ...current,
                      ...patch,
                      shopBaseDescription: patch.listing!.description,
                    },
                    readShopPreferences(options.sellerKey),
                    options,
                  ),
                );
              } catch (e) {
                editGroup(id, {
                  ...patch,
                  preparationError: `Vorgaben nicht übernommen: ${(e as Error).message}`,
                });
              }
            })();
          }}
          onOpen={() => setStep("listings")}
        />
      )}
      {step === "review" && (
        <ReviewBoard
          groups={groups}
          orphanIds={orphanIds}
          photoById={photoById}
          onRename={rename}
          onMovePhoto={movePhoto}
          onReorderPhoto={reorderPhoto}
          onSplitPhoto={splitPhotos}
          splitDisabled={busy}
          onDeleteGroup={deleteGroup}
          onAddGroup={addGroup}
          onConfirmUnassigned={confirmUnassignedPhotos}
          onWriteAll={writeAll}
          onBack={() => setStep("upload")}
          onOpenDrafts={() => setStep("listings")}
        />
      )}

      {step === "listings" && (
        <ListingsView
          photos={photos}
          groups={usableGroups}
          photoById={photoById}
          ebayConnected={ebayConnected}
          onEdit={editListing}
          onGroupEdit={(id, patch) => {
            const current = groupsRef.current.find((g) => g.id === id);
            if (
              current &&
              !inFlight.current.has(id) &&
              current.postStatus !== "posted"
            )
              editGroup(id, patch);
          }}
          onRenameSku={renameSku}
          onNumberSkus={(first) => {
            if (readOnly || groupsRef.current.some(g=>g.postStatus==="posting"))
              throw new Error("Bitte die laufende Veröffentlichung abwarten.");
            const current = groupsRef.current;
            const next = applyBatchSkus(current, first);
            const assigned = next.filter((group, index) => group !== current[index]);
            if (assigned.length) rememberBatchSku(current.find(group => group.photoIds.length)!.id, first.trim(), assigned.at(-1)!.sku);
            groupsRef.current = next;
            setGroups(next);
            return next.filter((g, i) => g !== current[i]).length;
          }}
          onRetry={(id, hint) => void writeGroup(id, false, hint)}
          onPost={postGroup}
          onSaveDraft={saveCurrentDraft}
          onPostAll={postAll}
          onWriteAll={writeAll}
          onReanalyzeAll={reanalyzeAll}
          onResume={() =>
            queue?.kind === "post"
              ? void postAll(queueIds.current)
              : void writeAll()
          }
          queue={queue}
          onPause={() => {
            queuePause.current = true;
            setQueue((q) => q && { ...q, paused: true });
          }}
          onBack={() => setStep("review")}
        />
      )}

      {step==="listings" && <details className="panel listing-settings-footer"><summary>Vorgaben und Kosten</summary>{settingsPanel}</details>}

      <dialog
        ref={publicationDialog}
        aria-labelledby="publication-heading"
        onCancel={backToListing}
        className="publication-confirmation"
        style={{ maxWidth: "36rem", padding: "1rem", borderRadius: "1rem" }}
      >
        {publicationConfirmation && (
          <>
            <h2 id="publication-heading">Veröffentlichung bestätigen</h2>
            <p>{publicationConfirmation.listing?.title}</p>
            <p>SKU: {publicationConfirmation.sku} · {publicationConfirmation.photoIds.length} Fotos</p>
            <div className="board-thumbs" aria-label="Fotos für eBay">
              {publicationConfirmation.photoIds.map((id, index) => {
                const photo = photoById(id);
                return photo && <img key={id} src={photo.previewUrl} alt={index === 0 ? "Titelbild" : `Foto ${index + 1}`} width={80} height={64} style={{ objectFit: "contain" }} />;
              })}
            </div>
            <p>
              Hauptkategorie:{" "}
              {publicationConfirmation.preparation?.categoryName ||
                publicationConfirmation.listing?.category_id}
            </p>
            {publicationConfirmation.listing?.secondary_category_id && (
              <p>
                Zweitkategorie:{" "}
                {publicationConfirmation.preparation?.secondaryCategoryName ||
                  publicationConfirmation.listing.secondary_category_id}

              </p>
            )}
            <p>
              <strong>
                Preis:{" "}
                {Number(
                  publicationConfirmation.listing?.suggested_price,
                ).toFixed(2)}{" "}
                EUR
              </strong>{" "}
              · Menge: 1
            </p>
            {materialTitleIssues(publicationConfirmation.listing!).map(warning => <p className="material-warning" key={warning}>{warning}</p>)}
            <dl className="publication-specifics">
              <dt>Zustand</dt><dd>{publicationConfirmation.preparation?.conditions.find(c => c.value === publicationConfirmation.listing?.ebay_condition)?.label || publicationConfirmation.listing?.ebay_condition}</dd>
              {publicationSpecifics(publicationConfirmation.listing!).map(([name,value]) => (
                <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
              ))}
              <dt>Zustandshinweis</dt><dd>{publicationConfirmation.listing?.condition_notes}</dd>
            </dl>
            <details><summary>Beschreibung ansehen</summary><p style={{ whiteSpace: "pre-wrap" }}>{publicationConfirmation.listing?.description}</p></details>
            <p>
              Das Angebot ist danach öffentlich und kann gekauft werden, auch
              bei hohem Preis. Es ist kein Entwurf.
            </p>
            <button
              type="button"
              autoFocus
              onClick={backToListing}
            >
              Zurück zum Bearbeiten
            </button>{" "}
            <button
              type="button"
              className="btn-primary"
              onClick={() =>
                void postGroup(
                  publicationConfirmation.id,
                  "publish",
                  JSON.stringify(publicationConfirmation),
                )
              }
            >
              Jetzt verbindlich auf eBay veröffentlichen
            </button>
          </>
        )}
      </dialog>

      <p className="footnote">
        Drafts and photos are saved on this device. Keep this tab open while a
        batch is processing.
      </p>
    </main>
  );
}
