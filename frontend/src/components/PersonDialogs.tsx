import { Button } from "@/components/primitives/button";
import { useState } from "react";
import { mutate } from "../api";
import { useAction, useApp } from "../context";
import { refreshData } from "../hooks";
import { undoAudit, type Audited } from "../audit";
import type { Person } from "../types";
import { Dialog, ErrorNotice, GallerySkeleton } from "./ui";
import { PersonPicker } from "./PersonPicker";
import { MergePreviewPanel, useMergePreview } from "./MergePreview";

export function RenameDialog({
  person,
  onClose,
}: {
  person: Person;
  onClose: () => void;
}) {
  const [name, setName] = useState(person.name ?? "");
  const action = useAction();
  const { pushUndo } = useApp();
  return (
    <Dialog
      open
      onClose={onClose}
      title="Give a familiar face a name"
      busy={action.busy}
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          let audit = 0;
          if (
            await action.run(
              async () => {
                const res = await mutate<Audited>(`/people/${person.id}`, { name: name.trim() }, "PATCH");
                audit = res.audit_id;
              },
              "Person renamed.",
            )
          ) {
            if (audit) pushUndo(`Renamed to ${name.trim() || person.display_name}`, undoAudit(audit));
            refreshData();
            onClose();
          }
        }}
      >
        <div className="dialog-body">
          <label className="field">
            Name
            <input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. Anik"
            />
          </label>
          <ErrorNotice error={action.error} />
        </div>
        <div className="dialog-footer">
          <Button type="button" className="button" disabled={action.busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="button primary" disabled={action.busy}>
            {action.busy ? "Saving..." : "Save name"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function MergeDialog({
  person,
  onClose,
  onMerged,
}: {
  person: Person;
  onClose: () => void;
  onMerged: (targetId: number) => void;
}) {
  const [target, setTarget] = useState<Person | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const preview = useMergePreview(person.id, target?.id ?? null);
  const action = useAction();
  const { pushUndo } = useApp();
  const ready = !!target && !!preview.data && (!preview.data.requires_acknowledgement || acknowledged);

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Merge ${person.display_name} into another person`}
      busy={action.busy}
    >
      <div className="dialog-body">
        <PersonPicker
          excluded={[person.id]}
          label="Merge into"
          onSelect={(picked) => {
            setTarget(picked);
            setAcknowledged(false);
          }}
        />
        {target && preview.loading && <GallerySkeleton label="Comparing faces" />}
        <ErrorNotice error={preview.error || action.error} retry={preview.error ? preview.reload : undefined} />
        {target && preview.data && (
          <MergePreviewPanel
            data={preview.data}
            acknowledged={acknowledged}
            onAcknowledge={setAcknowledged}
          />
        )}
      </div>
      <div className="dialog-footer">
        <Button type="button" className="button" disabled={action.busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          className="button primary"
          disabled={!ready || action.busy}
          onClick={() =>
            target &&
            void action.run(async () => {
              const res = await mutate<Audited>(`/people/${person.id}/merge`, {
                target_id: target.id,
                acknowledge_conflicts: acknowledged,
              });
              if (res.audit_id) {
                pushUndo(`Merged ${person.display_name} into ${target.display_name}`, undoAudit(res.audit_id));
              }
              refreshData();
              onClose();
              onMerged(target.id);
            }, "Merged.")
          }
        >
          {action.busy ? "Merging..." : target ? `Merge into ${target.display_name}` : "Choose a person"}
        </Button>
      </div>
    </Dialog>
  );
}
