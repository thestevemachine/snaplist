import { createHash } from "node:crypto";
import {
  exclusions,
  type Job,
  type Row,
  type Listing,
  type Backup,
  type Payload,
} from "./domain";
export const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export interface Adapter {
  useSource?(listing: Listing, backup?: Backup, note?: (message: string) => void): void;
  read(id: string): Promise<Listing>;
  backup(row: Row, account: string): Promise<Backup>;
  assertSnapshot?(backup: Backup): Promise<void>;
  prepare?(backup: Backup, target: number): Promise<Payload>;
  verify(
    backup: Backup,
    target: number,
    payload?: Payload,
    uuid?: string,
  ): Promise<{ feeCents: number }>;
  end(id: string): Promise<void>;
  ended(id: string): Promise<boolean>;
  reconcile(uuid: string, context?: {
    sku: string;
    progress?: Row["reconciliation"];
    checkpoint(progress: NonNullable<Row["reconciliation"]>): Promise<void>;
  }): Promise<string | null | "unknown">;
  create(payload: Payload, uuid: string): Promise<string>;
  compare(
    id: string,
    backup: Backup,
    target: number,
    payload?: Payload,
  ): Promise<boolean>;
  comparisonDetails?(): string[];
}
export interface Repository {
  save(job: Job): Promise<void>;
  paused?(job: Job): Promise<boolean>;
  pause?(job: Job): Promise<void>;
  authorized?(job: Job, row: Row): Promise<boolean>;
  completed?(job: Job, row: Row): Promise<void>;
  // Must be a persistent, atomic seller/item lock; never an in-memory live lock.
  lock(seller: string, item: string, job: string): Promise<boolean>;
}
export class TemporaryError extends Error {}
// Pagination is useful progress, not a failed retry. Persist before yielding.
export class ReconciliationPending extends TemporaryError {}
export class AuthorizationError extends Error {}
function transition(row: Row, phase: Row["phase"], note: string) {
  row.phase = phase;
  row.history.push({ at: new Date().toISOString(), phase, note });
}
export async function advance(
  job: Job,
  row: Row,
  adapter: Adapter,
  repo: Repository,
) {
  if (
    !job.confirmed ||
    ["completed", "review", "skipped"].includes(row.phase) ||
    (row.nextAttemptAt && row.nextAttemptAt > Date.now())
  )
    return;
  const preparing = ["selected", "backed_up", "verified"].includes(row.phase);
  const postcheckOnly =
    row.phase === "created" &&
    row.createAttempted === true &&
    Boolean(row.newId);
  if (
    job.mode === "live" &&
    !preparing &&
    !postcheckOnly &&
    !(await repo.authorized?.(job, row))
  )
    throw Error("Live-Pilot nicht freigegeben.");
  if (!(await repo.lock(job.seller, row.listing.id, job.id))) {
    transition(row, "skipped", "Bereits durch anderen Auftrag gesperrt");
    await repo.save(job);
    return;
  }
  if (
    job.paused &&
    !["end_requested", "ended", "create_requested", "created"].includes(
      row.phase,
    )
  )
    return;
  try {
    adapter.useSource?.(row.listing, row.backup, (note) => {
      if (!row.history.some(entry => entry.note === note))
        row.history.push({ at: new Date().toISOString(), phase: row.phase, note });
    });
    if (row.phase === "selected") {
      const fresh = await adapter.read(row.listing.id);
      const reasons = exclusions(fresh, job.seller, row.targetCents);
      if (reasons.length || fresh.priceCents !== row.originalCents)
        throw Error(
          reasons.join("; ") ||
            "Preis seit Vorschau geändert: neue Vorschau erforderlich.",
        );
      if (row.backup) {
        if (
          !row.backup.images.length ||
          row.backup.images.some((i) => !i.path || !i.sha256 || i.bytes <= 0)
        )
          throw Error("Vorhandene Bildsicherung unvollständig.");
        await adapter.assertSnapshot?.(row.backup);
        transition(
          row,
          "backed_up",
          "Original erneut bei eBay geprüft; vorhandene unveränderliche Sicherung wiederverwendet",
        );
      } else {
        row.backup = await adapter.backup(row, job.account);
        row.listing = row.backup.listing;
        if (
          !row.backup.images.length ||
          row.backup.images.some((i) => !i.path || !i.sha256 || i.bytes <= 0)
        )
          throw Error("Bildsicherung unvollständig.");
        transition(row, "backed_up", "Daten und Bilddateien gesichert");
      }
      await repo.save(job);
    }
    if (row.backup) adapter.useSource?.(row.listing, row.backup, (note) => {
      if (!row.history.some(entry => entry.note === note))
        row.history.push({ at: new Date().toISOString(), phase: row.phase, note });
    });
    if (row.phase === "backed_up") {
      if (adapter.prepare && !row.outgoing) {
        row.outgoing = await adapter.prepare(row.backup!, row.targetCents);
        await repo.save(job);
      }
      const v = await adapter.verify(
        row.backup!,
        row.targetCents,
        row.outgoing,
        row.uuid,
      );
      row.feeCents = v.feeCents;
      row.verifiedAt = Date.now();
      if (v.feeCents !== 0)
        throw Error("Gebühren benötigen gesonderte Freigabe.");
      transition(
        row,
        "verified",
        "Nicht veröffentlichende Vorprüfung erfolgreich",
      );
      await repo.save(job);
    }
    if (row.phase === "verified") {
      transition(row, "ready", "Bereit");
      await repo.save(job);
    }
    if (row.phase === "ready") {
      if (job.mode === "dry-run") {
        await adapter.assertSnapshot?.(row.backup!);
        job.previewDigest = digest(
          job.rows.map((r) => ({
            id: r.listing.id,
            original: r.originalCents,
            target: r.targetCents,
            percent: r.percent,
            backup: r.backup?.digest,
            outgoing: r.outgoing,
          })),
        );
        await repo.save(job);
        return;
      }
      if (job.mode === "live" && !(await repo.authorized?.(job, row)))
        throw Error("Live-Freigabe fehlt oder ist abgelaufen.");
      if (job.paused || (await repo.paused?.(job))) return;
      const fresh = await adapter.read(row.listing.id);
      if (
        exclusions(fresh, job.seller, row.targetCents).length ||
        fresh.priceCents !== row.originalCents ||
        fresh.quantity !== row.backup?.listing.quantity ||
        fresh.sold !== row.backup?.listing.sold
      )
        throw Error(
          "Status, Bestand oder Preis geändert: neue Vorschau erforderlich.",
        );
      if (
        job.mode === "live" &&
        (!row.verifiedAt || Date.now() - row.verifiedAt > 15 * 60 * 1000)
      ) {
        const verification = await adapter.verify(
          row.backup!,
          row.targetCents,
          row.outgoing,
          row.uuid,
        );
        if (verification.feeCents !== 0)
          throw Error("Geänderte Gebühren: neue Freigabe erforderlich.");
        row.verifiedAt = Date.now();
        await repo.save(job);
      }
      await adapter.assertSnapshot?.(row.backup!);
      transition(
        row,
        "end_requested",
        job.mode === "simulation"
          ? "Simulierte Beendigung angefordert"
          : "Beendigung angefordert",
      );
      await repo.save(job);
      await adapter.end(row.listing.id);
    }
    if (row.phase === "end_requested") {
      if (!(await adapter.ended(row.listing.id)))
        throw new TemporaryError("Ende noch nicht bestätigt.");
      const after = await adapter.read(row.listing.id);
      if (after.sold !== row.backup?.listing.sold || after.quantity !== row.backup?.listing.quantity)
        throw Error("Verkauf/Bestandsänderung im Übergang: manuelle Prüfung.");
      transition(row, "ended", "Ende bestätigt");
      await repo.save(job);
    }
    if (row.phase === "ended") {
      transition(
        row,
        "create_requested",
        job.mode === "simulation"
          ? "Simulierte Erstellung angefordert"
          : "Erstellung angefordert",
      );
      await repo.save(job);
    }
    if (row.phase === "create_requested") {
      if (job.mode === "live" && !(await repo.authorized?.(job, row)))
        throw Error("Live-Freigabe fehlt oder ist abgelaufen.");
      if (job.mode === "live") {
        const old = await adapter.read(row.listing.id);
        if (
          old.active ||
          old.seller !== job.seller ||
          old.site !== "Germany" ||
          old.sold !== row.backup?.listing.sold ||
          old.quantity !== row.backup?.listing.quantity ||
          (row.outgoing ?? row.backup?.payload)?.Quantity !== old.quantity
        )
          throw Error(
            "Ursprungsangebot vor Erstellung nicht sicher beendet oder Bestand seit der Sicherung geändert.",
          );
      }
      const found = row.createAttempted
        ? await adapter.reconcile(row.uuid, {
            sku: row.listing.sku,
            progress: row.reconciliation,
            checkpoint: async (progress) => {
              row.reconciliation = progress;
              row.history.push({ at: new Date().toISOString(), phase: row.phase,
                note: `eBay-Abgleich bis Bestandsseite ${progress.page - 1} gespeichert` });
              await repo.save(job);
            },
          })
        : null;
      if (found === "unknown")
        throw new TemporaryError("Erstellung unklar: eBay-Abgleich wird wiederholt; keine doppelte Erstellung.");
      if (!found) {
        if (!row.createAttempted && job.mode === "live") {
          const verification = await adapter.verify(
            row.backup!,
            row.targetCents,
            row.outgoing,
            row.uuid,
          );
          if (verification.feeCents !== 0)
            throw Error("Geänderte Gebühren: neue Freigabe erforderlich.");
        }
        row.createAttempted = true;
        await repo.save(job);
      }
      row.newId =
        found ??
        (await adapter.create(
          row.outgoing ?? {
            ...row.backup!.payload,
            StartPrice: (row.targetCents / 100).toFixed(2),
          },
          row.uuid,
        ));
      transition(row, "created", "Neue Artikelnummer bestätigt");
      row.reconciliation = undefined;
      await repo.save(job);
    }
    if (row.phase === "created") {
      if (
        !(await adapter.compare(
          row.newId!,
          row.backup!,
          row.targetCents,
          row.outgoing,
        ))
      )
        throw Error(
          `Nachprüfung abweichend: ${adapter.comparisonDetails?.().join(", ") || "manuelle Prüfung"}.`,
        );
      row.error = undefined;
      row.nextAttemptAt = undefined;
      await repo.completed?.(job, row);
      transition(
        row,
        "completed",
        job.mode === "simulation"
          ? "Simulierte Nachprüfung erfolgreich; alte/neue Artikelnummer gespeichert"
          : "Nachprüfung erfolgreich; alte/neue Artikelnummer gespeichert",
      );
      await repo.save(job);
    }
    row.error = undefined;
    row.nextAttemptAt = undefined;
  } catch (error) {
    if (!(error instanceof ReconciliationPending)) row.attempts++;
    if (error instanceof ReconciliationPending) {
      row.nextAttemptAt = Date.now() + 1000;
      row.error = "eBay-Bestand wird seitenweise nach der bestätigten Erstellung durchsucht.";
    } else if (error instanceof AuthorizationError) {
      job.paused = true;
      await repo.pause?.(job);
      row.error = "Autorisierung abgelaufen; Auftrag pausiert.";
    } else if (error instanceof TemporaryError && row.attempts <= 5) {
      row.nextAttemptAt =
        Date.now() + Math.min(300000, 1000 * 2 ** row.attempts);
      row.error = "Vorübergehender Fehler; Wiederaufnahme geplant.";
    } else {
      const needsRecovery = !row.newId && row.history.some(entry =>
        ["ended", "create_requested"].includes(entry.phase));
      transition(row, "review", "Manuelle Prüfung erforderlich");
      row.error =
        (needsRecovery ? "Originalangebot beendet · Wiederherstellung muss geprüft werden. " : "") +
        (error instanceof Error ? error.message : "Verarbeitung fehlgeschlagen.");
    }
    await repo.save(job);
  }
}
