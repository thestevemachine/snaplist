"use client";
import {CATALOG_SELECTION_VERSION,SELECTION_COUNTS,catalogWindow,selectCatalogRows} from "@/lib/relister/selection";
import { RECOVERY_BATCH_KEY, readRecoveryBatch, recoveryGroups, queueRecoveryGroups, recoveryBatchItems, type RecoveryBatch } from "@/lib/relister/recovery-batch";
import { requiresRecovery, unsafePhases } from "@/lib/relister/recovery";
import { useEffect, useMemo, useState, useRef } from "react";
import { apiPost } from "@/lib/api-client";
import {
  filtered,
  exclusions,
  reducedPrice,
  type Listing,
  type Job,
} from "@/lib/relister/domain";
const eur = (c: number) =>
  (c / 100).toLocaleString("de-DE", { style: "currency", currency: "EUR" });
const dateTime = (value?: string) => {
  if (!value || !Number.isFinite(Date.parse(value))) return "Zeitpunkt nicht verfügbar";
  return new Date(value).toLocaleString("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
  });
};
type JobRow = Job["rows"][number];

const publicationFinished = (row: JobRow) =>
  row.phase === "completed" || (row.phase === "review" && Boolean(row.newId) && !requiresRecovery(row));

function postcheckNote(row: JobRow) {
  if (row.phase !== "review" || !row.newId) return undefined;
  if (row.error === "Nachprüfung abweichend: Angebot.StartPrice.")
    return `Nachprüfung: Beim Abgleich mit eBay gab es eine Abweichung beim Startpreis. Vorgesehen waren ${eur(row.targetCents)}.`;
  if (row.error?.includes("Angebot.SecondaryCategory") || row.error?.includes("Angebot.PrimaryCategory"))
    return "Bitte die eBay-Kategorien prüfen. Beim Abgleich nach dem Einstellen gab es eine Abweichung.";
  return row.error ?? "Nachprüfung konnte nicht bestätigt werden.";
}

const completedRelist = (jobs: Job[], listingId: string) =>
  jobs
    .flatMap((job) => job.rows)
    .find(
      (row) =>
        row.listing.id === listingId &&
        publicationFinished(row) &&
        Boolean(row.newId),
    );
const phaseLabel: Record<Job["rows"][number]["phase"], string> = {
  selected: "Wartet auf Bearbeitung",
  backed_up: "Bilder gesichert",
  verified: "Vorprüfung erfolgreich",
  ready: "Bereit zum Neueinstellen",
  end_requested: "Altes Angebot wird beendet",
  ended: "Altes Angebot beendet",
  create_requested: "Neues Angebot wird erstellt",
  created: "Neues Angebot wird geprüft",
  completed: "Neu eingestellt",
  review: "Prüfung nötig",
  skipped: "Übersprungen",
};

const hasPendingRows = (job: Job) => job.confirmed && job.rows.some(row =>
  (!job.paused || (row.recoveryRequired && unsafePhases.has(row.phase))) &&
  !["completed", "review", "skipped"].includes(row.phase) && !(job.mode === "dry-run" && row.phase === "ready"));
const reviewLabel = (row: Job["rows"][number]) => row.history.some(entry =>
  ["ended", "create_requested"].includes(entry.phase))
  ? "Beendet · Wiederherstellung nötig"
  : row.history.some(entry => entry.phase === "end_requested")
    ? "eBay-Status unklar · Prüfung nötig"
    : "Prüfung nötig";
const lastProgress = (job: Job) => Math.max(Date.parse(job.createdAt) || 0,
  ...job.rows.flatMap(row => row.history.map(entry => Date.parse(entry.at) || 0)));
const recentWork = (job: Job, now: number) => hasPendingRows(job) && now - lastProgress(job) < 120_000;

function ProgressRing() {
  return <span className="spinner" aria-hidden="true" style={{
    display: "inline-block", borderColor: "currentColor",
    borderRightColor: "transparent", verticalAlign: "middle", marginInlineEnd: 6,
  }} />;
}

export default function ReLister() {
  const [now, setNow] = useState(Date.now());
  const [catalogReady,setCatalogReady]=useState(false);
  const [items, setItems] = useState<Listing[]>([]),
    [seller, setSeller] = useState(""),
    [query, setQuery] = useState(""),
    [percent, setPercent] = useState("0"),
    [selection, setSelection] = useState<string[]>([]),
    [jobs, setJobs] = useState<Job[]>([]),
    [preview, setPreview] = useState<Job>(),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [starting, setStarting] = useState(false),
    [syncRequested, setSyncRequested] = useState(false),
    [startError, setStartError] = useState(""),
    [startedJob, setStartedJob] = useState<Job>(),
    [retryingJob, setRetryingJob] = useState<string>(),
    [synced, setSynced] = useState(""),
    [sync, setSync] = useState<any>();
  const [recoveryBatch, setRecoveryBatch] = useState<RecoveryBatch>();
  const [bulkStarting, setBulkStarting] = useState(false);
  const recoveryBatchRef = useRef<RecoveryBatch | undefined>(undefined);
  const recoveryCursor = useRef(0);
  function updateRecoveryBatch(batch: RecoveryBatch) {
    recoveryBatchRef.current = batch;
    setRecoveryBatch(batch);
    try { localStorage.setItem(RECOVERY_BATCH_KEY, JSON.stringify(batch)); } catch { /* Optional local continuity only. */ }
  }
  const advancing = useRef(false);
  const activeJob = useRef<string | undefined>(undefined);
  const statusVersion = useRef<string | undefined>(undefined);
  const browserRunner = useRef(false);
  const [rowDetails, setRowDetails] = useState<Record<string, {
    history: JobRow["history"];
    backup?: { version: number; imageCount: number; digest: string };
    error?: string;
  }>>({});
  const currentJob = startedJob
    ? jobs.find((job) => job.id === startedJob.id) ?? startedJob
    : jobs.find((job) =>
        job.mode === "live" && job.confirmed &&
        job.rows.some((row) => !["completed", "review", "skipped"].includes(row.phase)),
      );
  const jobFinished = currentJob?.rows.filter(
    (row) => ["completed", "review", "skipped"].includes(row.phase),
  ).length ?? 0;
  const rows = useMemo(() => filtered(items, query, "oldest"), [items, query]);
  const syncing = syncRequested;
  const recoveryJobs = jobs.filter(job => job.recoveryRequired);
  const recoveryProgress = recoveryBatch ? recoveryBatchItems(recoveryBatch, jobs) : [];
  const recoveryDone = recoveryProgress.filter(item => item.state === "done").length;
  const recoveryAttention = recoveryProgress.filter(item => item.state === "attention").length;
  const recoveryPending = recoveryProgress.some(item => item.state === "running" || item.state === "waiting");
  useEffect(() => {
    if (bulkStarting || !recoveryProgress.length || recoveryDone !== recoveryProgress.length) return;
    recoveryBatchRef.current = undefined;
    setRecoveryBatch(undefined);
    try { localStorage.removeItem(RECOVERY_BATCH_KEY); } catch { /* Optional local continuity only. */ }
  }, [bulkStarting, recoveryDone, recoveryProgress.length]);
  const selectedItems = selection
    .map((id) => items.find((item) => item.id === id))
    .filter((item): item is Listing => Boolean(item));
  async function load() {
    const trackedIds = recoveryBatchRef.current?.groups.map(group => group.jobId) ?? [];
    const tracking = trackedIds.length ? `?recoveryJobs=${encodeURIComponent(trackedIds.join(","))}` : "";
    const response = await fetch(`/api/relister${tracking}`, { cache: "no-store" });
    const data = await response.json();
    if (!data.ok) throw Error(data.error);
    const ready=data.catalog?.seller==="SIMULATION" || data.sync?.document?.selectionVersion===CATALOG_SELECTION_VERSION;
    setCatalogReady(ready);
    const listings = ready ? catalogWindow(data.catalog?.listings ?? []) : [];
    const listingIds = new Set(listings.map((listing) => listing.id));
    setItems(listings);
    setSelection((current) => current.filter((id) => listingIds.has(id)));
    setSeller(data.catalog?.seller ?? "");
    setSynced(data.catalog?.synced_at ?? "");
    setJobs(data.jobs ?? []);
    setSync(data.sync);
    browserRunner.current = data.runner === "browser";
    const explicitlyPending = (data.jobs ?? []).find((job: Job) => job.id === activeJob.current && hasPendingRows(job));
    if (activeJob.current && !explicitlyPending) activeJob.current = undefined;
    const submittedJobs = new Set(recoveryBatchRef.current?.groups.filter(group => group.state !== "starting").map(group => group.jobId));
    const bulkPending = (data.jobs ?? []).filter((job: Job) => submittedJobs.has(job.id) && hasPendingRows(job));
    // Only IDs explicitly submitted through the bulk button may use this
    // lease-protected fallback, including a failed background-event handoff.
    const fallback = bulkPending.length ? bulkPending[recoveryCursor.current++ % bulkPending.length] : undefined;
    const pending = explicitlyPending ?? fallback;
    if (pending && !advancing.current) {
      advancing.current = true;
      try {
        const response = await apiPost("/api/relister", { action: "advance", id: pending.id });
        const result = await response.json();
        if (!result.ok) throw Error(result.error);
      } finally { advancing.current = false; }
    }
  }
  const hasRunningWork = syncing || bulkStarting || recoveryPending || jobs.some(job => recentWork(job, now)) || Boolean(activeJob.current);
  const currentStalled = Boolean(currentJob && hasPendingRows(currentJob) && !recentWork(currentJob, now));

  useEffect(() => {
    const refresh = () => { void load().catch((error) => setMessage(error.message)); };
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    try {
      const savedBatch = readRecoveryBatch(localStorage.getItem(RECOVERY_BATCH_KEY));
      if (savedBatch) { recoveryBatchRef.current = savedBatch; setRecoveryBatch(savedBatch); }
    } catch { /* The server workflow also works when device storage is unavailable. */ }
    refresh();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (!hasRunningWork) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refreshStatus() {
      setNow(Date.now());
      try {
        if (document.visibilityState === "visible") {
          const response = await fetch("/api/relister?view=status", { cache: "no-store" });
          const data = await response.json();
          if (!data.ok) throw Error(data.error);
          if (active && (activeJob.current || browserRunner.current || recoveryBatchRef.current?.groups.some(group => group.state !== "starting") || statusVersion.current !== data.version)) {
            await load();
            statusVersion.current = data.version;
          }
        }
      } catch (error) {
        if (active) setMessage(error instanceof Error ? error.message : "Status nicht verfügbar.");
      } finally {
        if (active) timer = setTimeout(refreshStatus, 10000);
      }
    }
    timer = setTimeout(refreshStatus, 10000);
    return () => { active = false; clearTimeout(timer); };
  }, [hasRunningWork]);

  async function loadDetails(job: string, row: string) {
    try {
      const params = new URLSearchParams({ view: "details", job, row });
      const response = await fetch(`/api/relister?${params}`, { cache: "no-store" });
      const data = await response.json();
      if (!data.ok) throw Error(data.error);
      setRowDetails((previous) => ({ ...previous, [row]: data }));
    } catch {
      setRowDetails((previous) => ({ ...previous, [row]: {
        history: [], error: "Details konnten nicht geladen werden. Bitte erneut öffnen.",
      } }));
    }
  }

  async function confirmJob(job: Job, ready = job.rows) {
    if (job.mode === "simulation") {
      if (
        !window.confirm(
          `Den Probelauf mit ${job.rows.length} Testangebot(en) starten? Es werden keine echten eBay-Angebote verändert.`,
        )
      )
        return;
    } else if (
      !window.confirm(
        `Jetzt genau diese ${ready.length} geprüften deutschen Angebote beenden und als neue eBay-Festpreisangebote erstellen?\n\n` +
          `Die alten Angebote werden beendet. Die neuen Artikel erhalten neue Artikelnummern und übernehmen die gesicherten Bilder, Angaben sowie Versand-, Rückgabe- und Zahlungsrichtlinien. Das sind echte neue Angebote, keine eBay-Wiedereinstellungen.\n\n` +
          `Einstellgebühr laut Vorprüfung: 0 €. Verkaufskosten und Kontingent können anfallen. Die Shop-Kategorie wird übernommen; Snaplist ändert keine Gutscheine oder Werbung.`,
      )
    ) {
      return;
    }
    await action("confirm", { id: job.id, digest: job.previewDigest, itemIds: ready.map(row => row.id) });
  }

  async function recoverAll() {
    if (bulkStarting || busy) return;
    const groups = recoveryGroups(jobs);
    if (!groups.length) return;
    setBulkStarting(true);
    setBusy(true);
    setMessage("");
    updateRecoveryBatch({ createdAt: Date.now(), groups });
    try {
      await queueRecoveryGroups(groups, async group => {
        const response = await apiPost("/api/relister", { action: "recover", id: group.jobId, itemIds: group.itemIds });
        const data = await response.json();
        if (!response.ok || !data.ok) throw Error(data.error || "Start nicht bestätigt.");
        return data.job as Job;
      }, (group, job) => {
        if (job) setJobs(current => [...current.filter(existing => existing.id !== job.id), job]
          .sort((a,b) => b.createdAt.localeCompare(a.createdAt)));
        const batch = recoveryBatchRef.current!;
        updateRecoveryBatch({ ...batch, groups: batch.groups.map(existing => existing.jobId === group.jobId ? group : existing) });
      });
      void load().catch(error => setMessage(error instanceof Error ? error.message : "Status konnte nicht geladen werden."));
    } catch (error) { setMessage(error instanceof Error ? error.message : "Status konnte nicht geladen werden."); }
    finally { setBulkStarting(false); setBusy(false); }
  }

  async function action(action: string, extra: Record<string, unknown> = {}) {
    setBusy(true);
    if (action === "sync") setSyncRequested(true);
    if (action === "start") {
      setStarting(true);
      setStartError("");
    }
    if (action === "retry-review" && typeof extra.id === "string") setRetryingJob(extra.id);
    setMessage("");
    try {
      const response = await apiPost("/api/relister", { action, ...extra });
      const data = await response.json();
      if (!data.ok) throw Error(data.error);
      if (["start", "confirm", "resume", "preview", "retry-review", "recover"].includes(action))
        activeJob.current = data.job?.id ?? (typeof extra.id === "string" ? extra.id : undefined);
      if (action === "pause" && activeJob.current === extra.id) activeJob.current = undefined;
      if (action === "preview") setPreview(data.job);
      else if (action === "confirm") setPreview(undefined);
      if (action === "start") {
        setStartedJob(data.job);
        setSelection([]);
        return;
      }
      await load();
      setMessage(
        action === "confirm" || action === "start"
          ? "Auftrag ausdrücklich freigegeben. Die Hintergrundverarbeitung übernimmt."
          : action === "sync" ? `${data.count} Angebote geladen. Zum Neueinstellen bitte auswählen und starten.` : "Gespeichert.",
      );
    } catch (e) {
      const message = e instanceof SyntaxError
        ? "Der Server hat keine lesbare Antwort geliefert."
        : e instanceof Error ? e.message : "Anfrage fehlgeschlagen.";
      if (action === "start") setStartError(message);
      else setMessage(message);
    } finally {
      setBusy(false);
      setStarting(false);
      setSyncRequested(false);
      setRetryingJob(undefined);
    }
  }
  let percentError = "";
  try {
    reducedPrice(4999, percent);
  } catch (e) {
    percentError = (e as Error).message;
  }
  return (
    <main className="container relister-page">
      <h1>Re-Lister</h1>
      {recoveryProgress.length > recoveryDone && <section className="panel" aria-label="Fortschritt der Wiederherstellung" aria-live="polite">
        <h2>{bulkStarting ? <><ProgressRing /> Alle offenen Fälle werden gestartet …</> : recoveryPending
          ? <><ProgressRing /> Offene Fälle werden bearbeitet</> : recoveryAttention ? "Wiederherstellung weiterhin offen" : "Prüfung der offenen Fälle beendet"}</h2>
        <p><strong>{recoveryDone} von {recoveryProgress.length} geklärt</strong>
          {recoveryAttention > 0 && ` · ${recoveryAttention} benötigen weitere Prüfung`}</p>
        <progress aria-label="Geklärte Wiederherstellungen" value={recoveryDone} max={recoveryProgress.length} style={{width:"100%"}} />
        <ul>{recoveryProgress.map(item => <li key={`${item.jobId}-${item.id}`}>
          <strong>SKU {item.row?.listing.sku || "—"}</strong> · {item.row?.listing.title || "Artikelstatus wird geladen"} · {item.label}
        </li>)}</ul>
      </section>}
      {recoveryJobs.length > 0 && <section className="panel" role="alert" aria-label="Wiederherstellung nötig">
        <h2>{recoveryJobs.some(job => job.rows.some(requiresRecovery)) ? "Sicherheitsstopp · Wiederherstellung offen" : "Gesichertes Angebot · Abschluss offen"}</h2>
        <p>Es werden keine weiteren Originalangebote beendet. Die Sicherungen offener Fälle werden nicht automatisch gelöscht. Diese Liste bleibt auch bei älteren Aufträgen sichtbar. Beim Fortsetzen werden Sicherung und eBay-Status erneut geprüft.</p>
        <button className="relister-primary" disabled={busy || bulkStarting || recoveryPending}
          onClick={() => void recoverAll()}>{bulkStarting ? <><ProgressRing /> Wird gestartet …</>
            : recoveryPending ? <><ProgressRing /> Bearbeitung läuft …</> : "Alle offenen Fälle bearbeiten"}</button>
        <p>Ein Klick stößt alle offenen Fälle gemeinsam an. Die gesicherte Verarbeitung prüft die Artikel der Reihe nach. Der Fortschritt steht direkt darüber.</p>
        {recoveryJobs.map(job => <div key={job.id}>
          {job.rows.filter(row => requiresRecovery(row) || unsafePhases.has(row.phase)).map(row => <p key={row.id}>
            <strong>SKU {row.listing.sku || "—"}</strong> · {row.listing.title} · Alt: {row.listing.id}
            {row.newId && <> · <a href={`https://www.ebay.de/itm/${encodeURIComponent(row.newId)}`}>Neues Angebot prüfen</a></>}
            {(row.phase === "review" || job.paused || !recentWork(job, now)) && <button disabled={busy || recoveryPending}
              onClick={() => action("recover", { id: job.id, itemIds: [row.id] })}>Gesichert fortsetzen</button>}
            {row.phase !== "review" && <span> · Statusabgleich läuft</span>}
          </p>)}
        </div>)}
      </section>}
      <p>
        <strong className="relister-status">
          {jobs.some(job => recentWork(job, now))
            ? "Ein bestätigter Auftrag läuft im Hintergrund. Fortschritt unten prüfen."
            : "Snaplist sichert und prüft die ausgewählten Angebote. Nach bestandener Prüfung beendet Snaplist das jeweilige Original und erstellt das neue eBay-Angebot."}
        </strong>
      </p>
      <p className="relister-intro">
        Neue Artikelnummern garantieren keinen Rankingvorteil. Beobachter und
        Angebotsgeschichte werden nicht automatisch übertragen. Neue Angebote
        können Verkaufsgebühren und Kontingent verbrauchen. Snaplist ändert
        bestehende Gutscheine und Werbung nicht.
      </p>
      <section className="panel relister-panel">
        <h2>Verkäuferbestand</h2>
        <p>
          Konto: {seller || "Noch nicht synchronisiert"} · Datenstand:{" "}
          {synced
            ? new Date(synced).toLocaleString("de-DE")
            : "Nicht verfügbar"}
          {syncing ? " · Abgleich im Hintergrund läuft" : ""}
        </p>
        <div className="relister-toolbar">
          <button
            className="relister-primary"
            disabled={busy || syncing}
            onClick={() => action("sync")}
          >
            Die 100 ältesten deutschen Angebote aktualisieren
          </button>
          <button disabled={busy || syncing} onClick={() => action("demo")}>
            Generalprobe: Testdaten laden
          </button>
        </div>
        <p>
          {syncing ? "Die 100 ältesten deutschen Angebote werden direkt von eBay geladen …" : (sync?.document.error ?? "")}
        </p>
        {syncing && <p role="status"><ProgressRing /> Liste wird geladen. Es werden keine Angebote beendet oder neu eingestellt.
          <progress aria-label="100 älteste deutsche Angebote werden geladen" style={{width:"100%",display:"block"}} />
        </p>}
        <p className="relister-safety-note">
          Einzelne fehlerhafte Angebote werden automatisch übersprungen; der Rest läuft weiter. Bei unklarer Beendigung oder Neuerstellung greift der Sicherheitsstopp. Der Katalog lädt die 100 ältesten aktiven deutschen Angebote ausschließlich auf deinen Klick, ältestes zuerst. Vor jedem Eingriff prüft
          Snaplist das ausgewählte Angebot direkt bei eBay. Es übernimmt den
          verfügbaren Restbestand und prüft nach dem Beenden, ob Bestand und
          Verkaufszahl mit der Sicherung übereinstimmen.
        </p>
        <p>
          Aufrufe: Nicht verfügbar. Seitenaufrufe, Suchimpressionen und
          Beobachter werden nicht gleichgesetzt. Datumssortierung bleibt
          nutzbar.
        </p>
        <label>
          Suche nach Titel oder SKU{" "}
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <p className="relister-view-summary">
          {syncing
            ? `Es bleiben die zuletzt gespeicherten Angebote sichtbar (${rows.length} passend). Der Live-Abgleich ersetzt sie nach Abschluss.`
            : !catalogReady ? "Bitte die 100 ältesten deutschen Angebote aktualisieren, um die neue Auswahl zu laden." : `Auswahl: die 100 ältesten aktiven deutschen Angebote (${rows.length} passend), ältestes zuerst.`}
        </p>
        <div className="relister-selection-actions">
          {SELECTION_COUNTS.map((n) => (
            <button
              key={n}
              disabled={busy || syncing || rows.length===0}
              onClick={() => setSelection(selectCatalogRows(rows,n))}
            >
              {n} auswählen
            </button>
          ))}
          <button onClick={() => setSelection([])}>Auswahl aufheben</button>
        </div>
        <p>{selection.length} Angebote ausgewählt.</p>
        {selectedItems.length > 0 && (
          <details className="relister-selected">
            <summary>Auswahl ansehen ({selectedItems.length})</summary>
            <ul>
              {selectedItems.map((item) => (
                <li key={item.id}>
                  {item.title} · {item.id} · {eur(item.priceCents)} ·{" "}
                  {item.started
                    ? new Date(item.started).toLocaleDateString("de-DE")
                    : "Datum fehlt"}{" "}
                  <button
                    type="button"
                    onClick={() =>
                      setSelection((current) =>
                        current.filter((id) => id !== item.id),
                      )
                    }
                  >
                    Entfernen
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
        <fieldset className="relister-price-options">
          <legend>Preis reduzieren um</legend>
          {[0, 2, 4, 6, 8, 10].map((n) => (
            <button
              key={n}
              aria-pressed={percent === String(n)}
              onClick={() => setPercent(String(n))}
            >
              {n} %
            </button>
          ))}
          <label>
            Eigener Prozentwert{" "}
            <input
              inputMode="decimal"
              value={percent}
              onChange={(e) => setPercent(e.target.value)}
            />
          </label>
          <p>
            Gewählt: {percent} % · Versandkosten bleiben erhalten. Spätere neue
            Erneuerungsaufträge reduzieren den dann aktuellen Preis erneut.
          </p>
          {percentError && <p role="alert">{percentError}</p>}
        </fieldset>
        <div className="relister-table-scroll">
          <table className="relister-table">
            <thead>
              <tr>
                <th>Auswahl</th>
                <th>Bild</th>
                <th>Titel / Artikel</th>
                <th>SKU</th>
                <th>Eingestellt</th>
                <th>Preis</th>
                <th>Aufrufe</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => {
                const reasons = exclusions(l, seller);
                return (
                  <tr key={l.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`${l.title} auswählen`}
                        checked={selection.includes(l.id)}
                        onChange={(e) =>
                          setSelection((v) =>
                            e.target.checked
                              ? [...v, l.id]
                              : v.filter((id) => id !== l.id),
                          )
                        }
                      />
                    </td>
                    <td>
                      {l.thumbnail &&
                      /^https:\/\/i\.ebayimg\.com\//.test(l.thumbnail) ? (
                        <img src={l.thumbnail} alt="" width={60} height={60} />
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {l.title}
                      <br />
                      <a
                        href={`https://www.ebay.de/itm/${encodeURIComponent(l.id)}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {l.id}
                      </a>
                    </td>
                    <td>{l.sku}</td>
                    <td>
                      {l.started
                        ? new Date(l.started).toLocaleDateString("de-DE")
                        : "Nicht verfügbar"}
                    </td>
                    <td>{eur(l.priceCents)}</td>
                    <td>{l.views ?? "Nicht verfügbar"}</td>
                    <td>{l.catalogOnly ? "Wird beim Start vollständig geprüft" : reasons.join("; ") || "Für Prüfung geeignet"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p>
          <button
            className="relister-primary"
            disabled={busy || starting || recoveryJobs.length > 0 || !selection.length || Boolean(percentError)}
            onClick={() => action(seller === "SIMULATION" ? "preview" : "start", { ids: selection, percent })}
          >
            {starting ? <><ProgressRing /> Auftrag wird gesendet …</>
              : seller === "SIMULATION" ? "Simulation vorbereiten"
              : "Ausgewählte Angebote jetzt neu einstellen"}
          </button>
        </p>
        {starting && <p role="status">Warte auf die Bestätigung von Snaplist …</p>}
        {startError && <p role="alert">Auftragsstart konnte nicht bestätigt werden. {startError}</p>}
        {currentJob && (
          <section className="relister-selected" aria-label="Fortschritt des Auftrags">
            <p role="status">
              {!currentJob.paused && !currentStalled && jobFinished < currentJob.rows.length && <ProgressRing />}
              <strong>{currentJob.paused ? "Auftrag pausiert" : currentStalled ? "Wartet · seit längerer Zeit kein Fortschritt gemeldet" : jobFinished === 0 &&
                currentJob.rows.every((row) => row.phase === "selected")
                ? "Auftrag angenommen · wartet auf Bearbeitung"
                : `${jobFinished} von ${currentJob.rows.length} bearbeitet`}</strong>
            </p>
            {(currentJob.paused || currentStalled) && <button disabled={busy}
              onClick={() => currentJob.recoveryRequired
                ? action("recover", { id: currentJob.id, itemIds: currentJob.rows.filter(row => requiresRecovery(row) || unsafePhases.has(row.phase)).map(row => row.id) })
                : action("resume", { id: currentJob.id })}>Diesen Auftrag ausdrücklich fortsetzen</button>}
            <progress aria-label="Bearbeitete Angebote" value={jobFinished} max={currentJob.rows.length} />
            <ul>
              {currentJob.rows.map((row) => (
                <li key={row.id}>
                  <strong>SKU {row.listing.sku || "—"}</strong> · {" "}
                  {row.listing.title} · {row.newId && row.phase === "review" && !requiresRecovery(row)
                    ? "Abgeschlossen · neu eingestellt"
                    : row.phase === "review" ? reviewLabel(row)
                      : row.phase === "ready" ? "Vorprüfung bestanden" : phaseLabel[row.phase]}
                  {row.newId && <> · <a href={`https://www.ebay.de/itm/${encodeURIComponent(row.newId)}`}>Neues Angebot</a></>}
                  {(postcheckNote(row) ?? row.error) && <> · {postcheckNote(row) ?? row.error}</>}
                </li>
              ))}
            </ul>
          </section>
        )}
      </section>
      {preview && (
        <section className="panel">
          <h2>
            {preview.mode === "simulation"
              ? "Unveränderliche Rabattvorschau – Simulation"
              : "Rabattvorschau – Sicherung und Vorprüfung laufen"}
          </h2>
          {preview.rows.map((r) => (
            <p key={r.id}>
              {r.listing.title}: {eur(r.originalCents)} − {r.percent} % ={" "}
              <strong>{eur(r.targetCents)}</strong> (−
              {eur(r.originalCents - r.targetCents)})
            </p>
          ))}
          {preview.mode === "simulation" ? (
            <>
              <p>
                Die Bestätigung gilt ausschließlich für simuliertes Beenden und
                simulierte Neuerstellung mit gesicherten Testbildern. Echte
                eBay-Angebote werden dabei nicht verändert.
              </p>
              <button disabled={busy} onClick={() => void confirmJob(preview)}>
                Geprüften Probelauf ausdrücklich bestätigen
              </button>
            </>
          ) : (
            <p>
              Es wird noch nichts beendet. Die endgültige Freigabe ist erst nach
              vollständiger Sicherung und Vorprüfung im Verlauf möglich.
            </p>
          )}
        </section>
      )}
      <section className="panel">
        <h2>Fortschritt und Verlauf</h2>
        {jobs.length > 0 && (
          <p className="relister-history-note">
            Die letzten 14 Vorgänge, nach Datum sortiert. Zum Öffnen oder
            Einklappen den jeweiligen Batch anklicken.
          </p>
        )}
        {jobs.filter((job, index) => index < 14 || job.recoveryRequired).map((j, index) => {
          const completed = j.rows.filter(publicationFinished).length;
          const completedEarlier = j.rows.filter(
            (r) => r.phase === "skipped" && Boolean(completedRelist(jobs, r.listing.id)),
          ).length;
          const needsReview = j.rows.filter((r) => r.phase === "review" && (!r.newId || requiresRecovery(r))).length;
          const skipped = j.rows.filter(
            (r) => r.phase === "skipped" && !completedRelist(jobs, r.listing.id),
          ).length;
          const retrying = retryingJob === j.id;
          const ready = j.rows.filter(r => r.phase === "ready");
          const allReady = j.mode === "dry-run" && j.rows.length > 0 && j.rows.every((r) => r.phase === "ready");
          const running =
            j.confirmed && !j.paused &&
            j.rows.some(
              (r) =>
                !["completed", "review", "skipped"].includes(r.phase) &&
                !(j.mode === "dry-run" && r.phase === "ready"),
            );
          const mode =
            j.mode === "simulation"
              ? "Simulation"
              : j.mode === "dry-run"
                ? "Sicherung & Vorprüfung"
                : "Live";
          const retryable =
            j.mode !== "simulation" && j.confirmed && !j.paused
              ? j.rows.filter(
                  (r) =>
                    (r.phase === "review" || (r.phase === "skipped" && Boolean(r.error))) &&
                    !r.newId &&
                    !r.createAttempted &&
                    !r.history.some((h) =>
                      ["end_requested", "ended", "create_requested", "created", "completed"].includes(h.phase),
                    ),
                )
              : [];
          return (
            <details
              className="relister-batch"
              key={j.id}
              open={index === 0 || running}
            >
              <summary className="relister-batch-summary">
                <span className="relister-batch-date">{dateTime(j.createdAt)}</span>
                <span className="relister-batch-mode">{mode}</span>
                <span>
                  {j.mode === "dry-run" && `${j.rows.filter((r) => r.phase === "ready").length}/${j.rows.length} bereit · `}{completed} neu eingestellt · {completedEarlier} schon vorher erledigt · {needsReview} Prüfung nötig · {skipped} übersprungen
                </span>
                <span className={running ? "relister-batch-running" : "relister-batch-state"}>
                  {(running || retrying) && <ProgressRing />}
                  {retrying ? "Erneute Prüfung startet" : j.paused
                    ? "Pausiert"
                    : running
                      ? "Läuft"
                      : needsReview
                        ? "Prüfung nötig"
                        : skipped
                          ? "Teilweise übersprungen"
                          : allReady ? "Bereit zum Neueinstellen" : "Abgeschlossen"}
                </span>
              </summary>
              <article className="relister-batch-content">
                {(running || j.paused) && !j.recoveryRequired && <button
                  disabled={busy}
                  onClick={() =>
                    action(j.paused ? "resume" : "pause", { id: j.id })
                  }
                >
                  {j.paused ? "Fortsetzen" : "Pausieren"}
                </button>}
                {retryable.length > 0 && (
                  <>
                    <p className="relister-history-note">
                      Die erneute Prüfung lädt die größten verfügbaren Bilder frisch von eBay. Angebote mit bestandener Vorprüfung kannst du separat neu einstellen.
                    </p>
                    <button
                      disabled={busy}
                      onClick={() =>
                        action("retry-review", {
                          id: j.id,
                          itemIds: retryable.map((r) => r.id),
                        })
                      }
                    >
                      {retrying ? <><ProgressRing /> Erneute Prüfung startet …</> : `Gesicherte Angebote erneut prüfen (${retryable.length})`}
                    </button>
                  </>
                )}
                {j.mode === "dry-run" && ready.length > 0 && !running && !j.paused && (
                    <button
                      className="relister-destructive"
                      disabled={busy}
                      onClick={() => void confirmJob(j, ready)}
                    >
                      {ready.length === 1 ? "Jetzt 1 geprüftes Angebot neu einstellen" : `Jetzt ${ready.length} geprüfte Angebote neu einstellen`}
                    </button>
                  )}
                {j.rows.map((r) => (
                  <article
                    className={`relister-history-row${publicationFinished(r) ? " is-completed" : ""}`}
                    key={r.id}
                  >
                    <div className="relister-history-preview">
                      {r.listing.thumbnail &&
                      /^https:\/\/i\.ebayimg\.com\//.test(r.listing.thumbnail) ? (
                        <img src={r.listing.thumbnail} alt="" width={72} height={72} />
                      ) : (
                        <div className="relister-history-placeholder" aria-hidden="true">—</div>
                      )}
                      <div className="relister-history-main">
                        <div className="relister-history-title-line">
                          <strong>{r.listing.title}</strong>
                          <span className={`relister-phase-badge${publicationFinished(r) ? " is-completed" : ""}`}>
                            {publicationFinished(r)
                              ? "Abgeschlossen · neu eingestellt"
                              : r.phase === "skipped" && completedRelist(jobs, r.listing.id)
                                ? "Bereits abgeschlossen"
                                : r.phase === "review"
                                  ? reviewLabel(r)
                                  : phaseLabel[r.phase]}
                          </span>
                        </div>
                        <div className="relister-history-meta">
                          <span>SKU {r.listing.sku || "—"}</span>
                          <span>Ursprünglich eingestellt: {dateTime(r.listing.started)}</span>
                          <span>{eur(r.originalCents)} → {eur(r.acceptedPriceCents ?? r.targetCents)}{r.acceptedPriceCents !== undefined && " · aktueller eBay-Preis übernommen"}</span>
                        </div>
                        {publicationFinished(r) ? (
                          <div className="relister-history-result">
                            <strong>
                              Neu eingestellt am{" "}
                              {dateTime(r.history.slice().reverse().find((h) => h.phase === "created" || h.phase === "completed")?.at)}
                            </strong>
                            {r.newId ? (
                              <a
                                href={`https://www.ebay.de/itm/${encodeURIComponent(r.newId)}`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                Aktuelles Listing ansehen · {r.newId}
                              </a>
                            ) : (
                              <span>Neue Artikelnummer nicht verfügbar</span>
                            )}
                            {postcheckNote(r) && <small>{postcheckNote(r)}</small>}
                          </div>
                        ) : r.phase === "skipped" && completedRelist(jobs, r.listing.id) ? (
                          <div className="relister-history-result">
                            <strong>Dieser Artikel wurde bereits in einem anderen Auftrag neu eingestellt.</strong>
                            <a
                              href={`https://www.ebay.de/itm/${encodeURIComponent(completedRelist(jobs, r.listing.id)!.newId!)}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Aktuelles Listing ansehen · {completedRelist(jobs, r.listing.id)!.newId}
                            </a>
                          </div>
                        ) : (
                          <span className="relister-history-status">
                            {r.error === "Unveränderliche Sicherung bereits vorhanden."
                              ? "Erneute Prüfung fehlgeschlagen: Die vorhandene Bildsicherung wurde nicht wiederverwendet. Bitte nach dem Update erneut prüfen."
                              : r.error
                                ? r.error.includes("21919137") ? "eBay hat die Bildauflösung abgelehnt. Starte die erneute Bildprüfung." : `Fehler: ${r.error}`
                                : r.phase === "review"
                                  ? "Manuelle Prüfung erforderlich"
                                  : r.phase === "ready" && j.mode === "dry-run"
                                    ? "Vorprüfung bestanden. Das Originalangebot wurde in diesem Batch noch nicht beendet."
                                    : phaseLabel[r.phase]}
                          </span>
                        )}
                      </div>
                    </div>
                    <details className="relister-history-details" onToggle={(event) => {
                      if (event.currentTarget.open) void loadDetails(j.id, r.id);
                    }}>
                      <summary>Auftragsdetails und Verlauf</summary>
                      <p>Alt: {r.listing.id} · Neu: {r.newId ?? "Noch nicht erstellt"}</p>
                      <p>
                        Erste Erfassung: {dateTime(r.listing.firstSeen)}. Ausgangspreis{" "}
                        {eur(r.originalCents)}, Zielpreis {eur(r.targetCents)}.
                      </p>
                      <p>
                        Geschätzte Einstellgebühren:{" "}
                        {r.feeCents === undefined ? "Noch nicht geprüft" : eur(r.feeCents)}
                        . Verkaufskosten und Kontingent separat beachten.
                      </p>
                      {rowDetails[r.id]?.backup && (
                        <p>
                          Sicherung v{rowDetails[r.id].backup!.version}: {rowDetails[r.id].backup!.imageCount} Bilddatei(en),
                          SHA256 {rowDetails[r.id].backup!.digest}
                        </p>
                      )}
                      {rowDetails[r.id]?.error && <p role="status">{rowDetails[r.id].error}</p>}
                      <ol>
                        {rowDetails[r.id]?.history.map((h, i) => (
                          <li key={i}>{dateTime(h.at)}: {h.note}</li>
                        ))}
                      </ol>
                    </details>
                  </article>
                ))}
              </article>
            </details>
          );
        })}
      </section>
      {message && <p role="status">{message}</p>}
    </main>
  );
}
