import { Button } from "@/components/primitives/button";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { mutate, number } from "../api";
import { undoAudit, type Audited } from "../audit";
import { useAction, useApp } from "../context";
import { Icon, type IconName } from "./Icon";
import { AddToAlbumDialog } from "./OrganizeActions";
import { ConfirmDialog } from "./ui";

/** Most items one share sheet is offered: each original is fetched into memory before sharing. */
const SHARE_LIMIT = 20;

async function shareOriginals(ids: number[]) {
  if (typeof navigator.share !== "function" || typeof navigator.canShare !== "function")
    throw new Error("This browser cannot open the system share sheet. Try Safari, or add the items to an album.");
  if (ids.length > SHARE_LIMIT) throw new Error(`Share up to ${SHARE_LIMIT} items at a time.`);
  const files = await Promise.all(ids.map(async (id) => {
    const response = await fetch(`/api/media/${id}/share-file`);
    if (!response.ok) throw new Error(`Could not read item ${id} (${response.status}).`);
    const blob = await response.blob();
    const disposition = response.headers.get("content-disposition") ?? "";
    const encodedName = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
    const plainName = /filename="([^"]+)"/i.exec(disposition)?.[1];
    return new File([blob], encodedName ? decodeURIComponent(encodedName) : (plainName || `item-${id}`), { type: blob.type });
  }));
  if (!navigator.canShare({ files })) throw new Error("These file types cannot be shared from the browser.");
  try {
    await navigator.share({ files });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;  // the user closed the sheet
    throw error;
  }
}

/** A tab-specific action (Restore, Remove from album, …) shown next to the standard ones. */
export interface SelectionAction {
  key: string;
  label: string;
  icon: IconName;
  /** Runs with the selected ids. Resolve to keep the selection, or return "clear" to clear it. */
  run: (ids: number[]) => Promise<unknown> | unknown;
  /** Ask first (a destructive action). */
  confirm?: { title: (count: number) => string; description: string; label?: string };
  success?: string;
  /** Clear the selection after it succeeds (default true). */
  clears?: boolean;
}

/** Which of Share / Add to album / Delete (to Deleted) to show; all by default. */
export interface StandardActions { share?: boolean; album?: boolean; remove?: boolean }

/**
 * Replaces the top bar while anything is selected: close + count on the left, actions on the right.
 * Rendered into <body> and pinned over the app's top bar, so pages need no layout changes.
 */
export function SelectionBar({ ids, onClear, onDeleted, actions = [], standard = {} }: {
  ids: number[];
  onClear: () => void;
  /** After the standard Delete moved items to Deleted (refresh the list). */
  onDeleted?: (ids: number[]) => void;
  actions?: SelectionAction[];
  standard?: StandardActions;
}) {
  const action = useAction();
  const { pushUndo } = useApp();
  const [album, setAlbum] = useState(false);
  const [remove, setRemove] = useState(false);
  const [confirming, setConfirming] = useState<SelectionAction | null>(null);
  const show = { share: true, album: true, remove: true, ...standard };
  const active = ids.length > 0;
  const dialogOpen = album || remove || confirming !== null;
  useEffect(() => {
    if (!active) return;   // the bar (and the hidden top bar) only exist while something is selected
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !dialogOpen && !(event.target instanceof Element && event.target.closest("dialog[open]"))) onClear();
    };
    window.addEventListener("keydown", onKey);
    document.documentElement.classList.add("has-selection-bar");
    return () => {
      window.removeEventListener("keydown", onKey);
      document.documentElement.classList.remove("has-selection-bar");
    };
  }, [active, onClear, dialogOpen]);
  if (!active) return null;

  const perform = async (item: SelectionAction) => {
    const target = [...ids];
    await item.run(target);
    if (item.clears !== false) onClear();
  };
  return createPortal(
    <>
      <div className="selection-bar" role="toolbar" aria-label="Selected items">
        <div className="selection-bar-start">
          <Button type="button" className="icon-button selection-bar-close" onClick={onClear} aria-label="Clear selection" title="Clear selection (Esc)">
            <Icon name="close" size={18} />
          </Button>
          <span className="selection-bar-count" aria-live="polite">
            <span className="selection-bar-badge">{number(ids.length)}</span>
            <span className="selection-bar-label">selected</span>
          </span>
        </div>
        <div className="selection-bar-actions">
          {actions.map(item => (
            <Button
              key={item.key}
              type="button"
              className={`selection-bar-btn${item.confirm ? " is-danger" : ""}`}
              disabled={action.busy}
              title={item.label}
              aria-label={item.label}
              onClick={() => item.confirm ? setConfirming(item) : void action.run(() => perform(item), item.success)}
            >
              <Icon name={item.icon} size={16} />
              <span className="selection-bar-btn-text">{item.label}</span>
            </Button>
          ))}
          {show.share && (
            <Button
              type="button"
              className="selection-bar-btn"
              disabled={action.busy}
              title="Share"
              aria-label="Share"
              onClick={() => void action.run(() => shareOriginals(ids))}
            >
              <Icon name="share" size={16} />
              <span className="selection-bar-btn-text">Share</span>
            </Button>
          )}
          {show.album && (
            <Button
              type="button"
              className="selection-bar-btn is-primary"
              disabled={action.busy}
              title="Add to album"
              aria-label="Add to album"
              onClick={() => setAlbum(true)}
            >
              <Icon name="plus" size={16} />
              <span className="selection-bar-btn-text">Add to album</span>
            </Button>
          )}
          {show.remove && (actions.length > 0 || show.share || show.album) && (
            <span className="selection-bar-divider" aria-hidden="true" />
          )}
          {show.remove && (
            <Button
              type="button"
              className="selection-bar-btn is-danger"
              disabled={action.busy}
              title="Delete"
              aria-label="Delete"
              onClick={() => setRemove(true)}
            >
              <Icon name="trash" size={16} />
              <span className="selection-bar-btn-text">Delete</span>
            </Button>
          )}
        </div>
      </div>
      {album && <AddToAlbumDialog ids={ids} onClose={() => setAlbum(false)} onDone={() => { setAlbum(false); onClear(); }} />}
      <ConfirmDialog
        open={remove}
        onClose={() => setRemove(false)}
        title={`Move ${number(ids.length)} item${ids.length === 1 ? "" : "s"} to Deleted?`}
        description="Original files stay on disk. You can restore them from Deleted, or remove them for good later."
        label="Delete"
        success="Moved to Deleted."
        onConfirm={async () => {
          const target = [...ids];
          const result = await mutate<Audited>("/batch/delete", { media_ids: target });
          pushUndo(`Deleted ${target.length} item(s)`, undoAudit(result.audit_id));
          onDeleted?.(target);
          onClear();
        }}
      />
      <ConfirmDialog
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        title={confirming?.confirm?.title(ids.length) ?? ""}
        description={confirming?.confirm?.description ?? ""}
        label={confirming?.confirm?.label ?? confirming?.label ?? "Confirm"}
        success={confirming?.success}
        onConfirm={async () => { if (confirming) await perform(confirming); }}
      />
    </>,
    document.body,
  );
}
