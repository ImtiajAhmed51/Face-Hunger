import { Button } from "@/components/primitives/button";
import { useState } from "react";
import { Icon } from "../components/Icon";
import { mutate } from "../api";
import { useAction } from "../context";
import { useResource } from "../hooks";
import { ConfirmDialog, ErrorNotice } from "../components/ui";

interface History { folder: string; restore_to: string; count: number; origin: string; token: string }

function folderLeaf(path: string) {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

export function PersonFolderHistory() {
  const history = useResource<{ items: History[] }>("/person-folders/history");
  const [token, setToken] = useState("");
  const [confirm, setConfirm] = useState<History | null>(null);
  const [all, setAll] = useState<History[] | null>(null);
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState("");
  const [skips, setSkips] = useState<{ file: string; reason: string }[]>([]);
  const action = useAction();
  const items = history.data?.items ?? [];
  const selected = items.find(i => i.token === token);
  return (
    <details className="folder-history">
      <summary>
        <span className="folder-history-icon" aria-hidden="true">
          <Icon name="restore" size={16} />
        </span>
        <span className="folder-history-title">Undo folder moves</span>
        {items.length > 0 && (
          <span className="folder-history-badge">
            {items.length.toLocaleString()} {items.length === 1 ? "group" : "groups"}
          </span>
        )}
        <Icon name="chevronRight" size={16} className="folder-history-chevron" />
      </summary>
    <div className="folder-history-body">
      <p className="muted small-text">Recover earlier locations from local backups, then choose the files to restore.</p>
      <div className="inline-actions">
        <Button className="button small" disabled={action.busy} onClick={() => void action.run(async () => {
          const r = await mutate<{ recovered: number; unmatched: number }>("/person-folders/recover-history", {});
          setMessage(`Added ${r.recovered} files to move history. ${r.unmatched} files have no verified backup location.`);
          setSkips([]);
          history.reload();
        })}>{action.busy ? "Checking…" : "Find earlier moves"}</Button>
        {items.length > 0 && <Button className="button primary small" disabled={action.busy} onClick={() => {
          setProgress(""); setAll([...items]);
        }}>Undo all moves ({items.reduce((sum, item) => sum + item.count, 0).toLocaleString()} files)</Button>}
      </div>
      <ErrorNotice error={action.error || history.error} retry={history.error ? history.reload : undefined} />
      {all && <ConfirmDialog open title="Undo all folder moves?"
        label="Restore all files" onClose={() => setAll(null)}
        description={progress || `Restore ${all.reduce((sum, i) => sum + i.count, 0).toLocaleString()} files across ${all.length} groups to their recorded or backup locations. Existing files will be skipped. Keep this page open until the restore finishes.`}
        onConfirm={async () => {
          let restored = 0;
          const failed: typeof skips = [];
          try {
            for (let start = 0; start < all.length; start += 8) {
              const batch = all.slice(start, start + 8);
              setProgress(`Restoring groups ${start + 1}–${start + batch.length} of ${all.length}. Restored ${restored} files. Skipped ${failed.length}.`);
              const r = await mutate<{ restored: number; failed: typeof skips }>("/person-folders/undo-batch", { tokens: batch.map(i => i.token) });
              restored += r.restored;
              failed.push(...r.failed);
            }
          } catch (error) {
            setAll(null);
            setMessage(`Restore interrupted. Restored ${restored} files in completed batches. Review the remaining history. ${error instanceof Error ? error.message : ""}`);
            return;
          } finally { setSkips(failed); history.reload(); }
          setMessage(`Restored ${restored} files. Skipped ${failed.length}.`);
        }} />}
      {items.length > 0 && (
        <div className="folder-history-restore">
          <label className="field">Restore group<select value={selected?.token ?? ""} onChange={e => setToken(e.target.value)}>
            <option value="">Choose a folder and destination</option>
            {items.map(i => <option key={i.token} value={i.token}>{folderLeaf(i.folder)} → {i.restore_to} ({i.count})</option>)}
          </select></label>
          {selected && <Button className="button small" disabled={action.busy} onClick={() => setConfirm(selected)}>Review undo</Button>}
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {!!skips.length && <details><summary>Skipped files</summary>{skips.map((f, i) => <p key={i}>{f.file} — {f.reason}</p>)}</details>}
      {confirm && <ConfirmDialog open title="Restore original files?"
        description={`Move ${confirm.count} files from ${confirm.folder} to ${confirm.restore_to}. This location comes from ${confirm.origin === "backup" ? "a matching database backup" : "the recorded move"}. Occupied destinations are skipped.`}
        label="Restore files" onClose={() => setConfirm(null)} onConfirm={async () => {
          try {
            const r = await mutate<{ restored: number; failed: typeof skips }>("/person-folders/undo", { token: confirm.token });
            setMessage(`Restored ${r.restored} files. Skipped ${r.failed.length}.`);
            setSkips(r.failed);
          } finally { history.reload(); }
        }} />}
    </div>
  </details>
  );
}
