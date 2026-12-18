"use client";

import { canRegroup, partitionUnassigned } from "@/lib/regroup";
import { useEffect, useState } from "react";
import type { ItemGroup, Photo } from "@/lib/types";

interface ReviewBoardProps {
  groups: ItemGroup[];
  orphanIds: string[];
  photoById: (id: string) => Photo | undefined;
  onRename: (groupId: string, name: string) => void;
  onMovePhoto: (photoId: string, toGroupId: string | "orphans") => void;
  onReorderPhoto: (groupId: string, fromIndex: number, toIndex: number) => void;
  onSplitPhoto: (groupId: string, afterIndex: number) => void;
  splitDisabled: boolean;
  onDeleteGroup: (groupId: string) => void;
  onAddGroup: () => void;
  onWriteAll: () => void;
  onBack: () => void;
  onOpenDrafts?: () => void;
  onConfirmUnassigned: (parts: string[][]) => void;
}

function MoveSelect({
  photoId,
  currentGroupId,
  groups,
  onMovePhoto,
}: {
  photoId: string;
  currentGroupId: string | "orphans";
  groups: ItemGroup[];
  onMovePhoto: ReviewBoardProps["onMovePhoto"];
}) {
  return (
    <select
      className="move-select"
      value={currentGroupId}
      aria-label="Foto einem anderen Artikel zuordnen"
      disabled={groups.some(g=>g.id===currentGroupId && !canRegroup(g))}
      onChange={(e) => onMovePhoto(photoId, e.target.value as string)}
      onClick={(e) => e.stopPropagation()}
    >
      {groups.map((g) => (
        <option key={g.id} value={g.id} disabled={!canRegroup(g)}>
          {g.name}
        </option>
      ))}
      <option value="orphans">Bitte prüfen</option>
    </select>
  );
}

interface DragState {
  draggable?: boolean;
  isCover?: boolean;
  dragging?: boolean;
  dropTarget?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  onDragEnter?: () => void;
  onDragEnd?: () => void;
  onDrop?: () => void;
}

function Thumb({
  photoId,
  groupId,
  groups,
  photoById,
  onMovePhoto,
  drag,
}: {
  photoId: string;
  groupId: string | "orphans";
  groups: ItemGroup[];
  photoById: ReviewBoardProps["photoById"];
  onMovePhoto: ReviewBoardProps["onMovePhoto"];
  drag?: DragState;
}) {
  const photo = photoById(photoId);
  if (!photo) return null;
  const cls = ["board-thumb"];
  if (drag?.draggable) cls.push("draggable");
  if (drag?.dragging) cls.push("dragging");
  if (drag?.dropTarget) cls.push("drop-target");
  return (
    <figure
      className={cls.join(" ")}
      draggable={drag?.draggable || undefined}
      onDragStart={drag?.onDragStart}
      onDragEnter={drag?.onDragEnter}
      onDragOver={drag?.draggable ? (e) => e.preventDefault() : undefined}
      onDrop={drag?.onDrop}
      onDragEnd={drag?.onDragEnd}
    >
      <div className="board-thumb-img">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={photo.previewUrl} alt="Artikelfoto" />
        {drag?.isCover && <span className="thumb-cover-badge">Titelbild</span>}
      </div>
      <MoveSelect
        photoId={photoId}
        currentGroupId={groupId}
        groups={groups}
        onMovePhoto={onMovePhoto}
      />
    </figure>
  );
}

// A group's ordered photo strip with drag-to-reorder. Order is the eBay photo
// order (first = cover), so reordering here flows straight through to publish.
function PhotoGrid({
  group,
  groups,
  photoById,
  onMovePhoto,
  onReorderPhoto,
  onSplitPhoto,
  splitDisabled,
}: {
  group: ItemGroup;
  groups: ItemGroup[];
  photoById: ReviewBoardProps["photoById"];
  onMovePhoto: ReviewBoardProps["onMovePhoto"];
  onReorderPhoto: ReviewBoardProps["onReorderPhoto"];
  onSplitPhoto: ReviewBoardProps["onSplitPhoto"];
  splitDisabled: boolean;
}) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);

  const reset = () => {
    setDragIndex(null);
    setOverIndex(null);
  };

  return (
    <div className="board-thumbs">
      {group.photoIds.map((pid, i) => (
        <div key={pid}>
        <Thumb
          photoId={pid}
          groupId={group.id}
          groups={groups}
          photoById={photoById}
          onMovePhoto={onMovePhoto}
          drag={{
            draggable: !splitDisabled && canRegroup(group) && group.photoIds.length > 1,
            isCover: i === 0,
            dragging: dragIndex === i,
            dropTarget:
              overIndex === i && dragIndex !== null && dragIndex !== i,
            onDragStart: (e) => {
              setDragIndex(i);
              e.dataTransfer.effectAllowed = "move";
              // Firefox won't start a drag unless some data is set.
              e.dataTransfer.setData("text/plain", pid);
            },
            onDragEnter: () => setOverIndex(i),
            onDragEnd: reset,
            onDrop: () => {
              if (dragIndex !== null && dragIndex !== i) {
                onReorderPhoto(group.id, dragIndex, i);
              }
              reset();
            },
          }}
        />
        {!splitDisabled && i < group.photoIds.length - 1 && (
          <button type="button" className="btn btn-ghost" onClick={() => onSplitPhoto(group.id, i)}>
            Danach trennen
          </button>
        )}
        </div>
      ))}
    </div>
  );
}

export function ReviewBoard({
  groups,
  orphanIds,
  photoById,
  onRename,
  onMovePhoto,
  onReorderPhoto,
  onDeleteGroup,
  onSplitPhoto,
  splitDisabled,
  onAddGroup,
  onWriteAll,
  onBack,
  onOpenDrafts,
  onConfirmUnassigned,
}: ReviewBoardProps) {
  const [unassignedCuts,setUnassignedCuts]=useState<Set<string>>(new Set());
  const [confirmationError,setConfirmationError]=useState("");
  useEffect(()=>{
    const valid=new Set(orphanIds.slice(0,-1));
    setUnassignedCuts(previous=>{
      const next=new Set([...previous].filter(id=>valid.has(id)));
      return next.size===previous.size ? previous : next;
    });
    setConfirmationError("");
  },[orphanIds]);
  const units=partitionUnassigned(orphanIds,unassignedCuts);
  function toggleUnassignedCut(id:string) {
    setUnassignedCuts(previous=>{const next=new Set(previous);next.has(id)?next.delete(id):next.add(id);return next;});
    setConfirmationError("");
  }
  function confirmUnits() {
    try {onConfirmUnassigned(units);setUnassignedCuts(new Set());setConfirmationError("");}
    catch(error){setConfirmationError((error as Error).message);}
  }
  const totalPhotos =
    groups.reduce((n, g) => n + g.photoIds.length, 0) + orphanIds.length;
  const usableGroups = groups.filter((g) => g.photoIds.length > 0);
  const pending = usableGroups.filter(g=>!g.cloudBatchId && (g.status==="idle" || g.status==="error"));

  return (
    <section className="panel" aria-labelledby="review-heading">
      <div className="result-head">
        <h3 id="review-heading">{groups.length} Artikel gefunden</h3>
        <span className="badge">{totalPhotos} Fotos sortiert</span>
      </div>
      <p style={{ marginTop: 0, color: "var(--color-ink-soft)" }}>
        Prüfe die Zuordnung. Du kannst Artikel umbenennen und Fotos neu
        anordnen. Das erste Foto wird das eBay-Titelbild. Über das Menü unter
        einem Foto kannst du es einem anderen Artikel zuordnen. Erstelle
        anschließend die Entwürfe. „Danach trennen“ teilt die Fotos in zwei Artikel. Nur die beiden betroffenen Entwürfe werden anschließend neu erstellt; andere Entwürfe bleiben erhalten. Die zweite Brille braucht eine eigene SKU.
      </p>

      <div className="board">
        {groups.map((group) => (
          <article className="board-item" key={group.id}>
            <header className="board-item-head">
              <input
                type="text"
                className="board-name"
                value={group.name}
                aria-label="Artikelname"
                disabled={!canRegroup(group)}
                onChange={(e) => onRename(group.id, e.target.value)}
              />
              <button
                type="button"
                className="btn-ghost danger"
                aria-label={`Delete ${group.name}`}
                disabled={!canRegroup(group)}
                onClick={() => onDeleteGroup(group.id)}
              >
                Delete
              </button>
            </header>
            {group.photoIds.length === 0 ? (
              <p className="board-empty">
                Noch leer – Fotos über das Menü unter einem Foto zuordnen.
              </p>
            ) : (
              <PhotoGrid
                group={group}
                groups={groups}
                photoById={photoById}
                onMovePhoto={onMovePhoto}
                onReorderPhoto={onReorderPhoto}
                onSplitPhoto={onSplitPhoto}
                splitDisabled={splitDisabled || group.postStatus === "posted" || Boolean(group.publicationAttemptSku) || Boolean(group.cloudBatchId && !group.listing && group.status !== "error")}
              />
            )}
          </article>
        ))}
      </div>

      {orphanIds.length > 0 && (
        <article className="board-item needs-review">
          <header className="board-item-head">
            <strong>⚠️ Bitte prüfen ({orphanIds.length})</strong>
            <span
              style={{ fontSize: "0.82rem", color: "var(--color-ink-faint)" }}
            >
              Diese Fotos konnten nicht eindeutig zugeordnet werden. Gehören sie zu einer Brille, bestätige sie zusammen. Sind mehrere Brillen enthalten, trenne nach dem letzten Foto jeder Brille.
            </span>
          </header>
          {units.map((unit,index)=>(
            <div className="unassigned-unit" key={unit[0]}>
              <strong>Brille {index+1} · {unit.length} Fotos</strong>
              <div className="board-thumbs">
                {unit.map(pid=>(
                  <div key={pid}>
                    <Thumb photoId={pid} groupId="orphans" groups={groups} photoById={photoById} onMovePhoto={onMovePhoto} />
                    {pid!==orphanIds.at(-1) && <button type="button" className="btn btn-ghost" disabled={splitDisabled}
                      aria-pressed={unassignedCuts.has(pid)} onClick={()=>toggleUnassignedCut(pid)}>
                      {unassignedCuts.has(pid) ? "Trennung aufheben" : "Danach trennen"}
                    </button>}
                  </div>
                ))}
              </div>
            </div>
          ))}
          <button type="button" className="btn btn-primary" disabled={splitDisabled} onClick={confirmUnits}>
            {units.length===1 ? "Diese Fotos gehören zu einer Brille – bestätigen" : `Zuordnung bestätigen (${units.length} Brillen)`}
          </button>
          <p>Danach wird für jede bestätigte Brille ein eigener Entwurf erstellt, sobald du unten „Fehlende Entwürfe erstellen“ anklickst.</p>
          {confirmationError && <p role="alert" className="note-error">{confirmationError}</p>}
        </article>
      )}

      <div className="result-actions">
        {onOpenDrafts && <button type="button" className="btn btn-ghost" onClick={onOpenDrafts}>Zurück zu den Entwürfen</button>}
        <button type="button" className="btn btn-ghost" onClick={onBack}>
          ← Zurück zu den Fotos
        </button>
        <button type="button" className="btn btn-ghost" onClick={onAddGroup}>
          ＋ Neuer Artikel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={onWriteAll}
          disabled={usableGroups.length === 0 || splitDisabled || orphanIds.length > 0}
        >
          ✍️ {orphanIds.length ? "Erst offene Fotozuordnung bestätigen" : pending.length ? `${pending.length} fehlende Entwürfe erstellen` : "Vorhandene Entwürfe öffnen"}
        </button>
      </div>
    </section>
  );
}
