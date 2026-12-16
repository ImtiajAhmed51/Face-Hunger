import { useState } from "react";
import { mutate } from "../api";
import { useAction, useApp } from "../context";
import { useResource } from "../hooks";
import { Icon } from "./Icon";
import { Button } from "./primitives/button";
import { ConfirmDialog, ErrorNotice } from "./ui";

type Viewer = { id: number; name: string };

export function ViewerAccess({ enabled }: { enabled: boolean }) {
  const viewers = useResource<{ items: Viewer[] }>("/settings/viewers");
  const action = useAction();
  const { notify } = useApp();
  const [name, setName] = useState("");
  const [invite, setInvite] = useState<{ name: string; code: string } | null>(null);
  const [revoke, setRevoke] = useState<Viewer | null>(null);
  const [copied, setCopied] = useState(false);
  return <section className="settings-section viewer-access" aria-labelledby="viewer-access-heading">
    <header className="section-heading">
      <div>
        <h2 id="viewer-access-heading" tabIndex={-1}>User access</h2>
        <p>Admins manage the library. Viewers can browse photos, videos, people, and albums. Give each viewer their own access code.</p>
      </div>
    </header>
    <ErrorNotice error={viewers.error || action.error} retry={viewers.reload} />
    {!enabled && <p className="muted small-text">Set the admin network passphrase to add viewers.</p>}
    <form className="viewer-access-form" onSubmit={event => {
      event.preventDefault();
      const label = name.trim();
      if (!enabled || !label) return;
      void action.run(async () => {
        const created = await mutate<{ code: string }>("/settings/viewers", { name: label });
        setInvite({ name: label, code: created.code });
        setName("");
        setCopied(false);
      }, "Viewer access added.");
    }}>
      <label className="field"><span>Viewer name</span>
        <input value={name} onChange={event => setName(event.target.value)} maxLength={80} required disabled={!enabled || !!invite} />
      </label>
      <Button className="button primary" type="submit" disabled={!enabled || !name.trim() || action.busy || !!invite}>
        <Icon name="plus" size={16} />{action.busy ? "Adding…" : "Add viewer"}
      </Button>
    </form>
    {invite && <div className="viewer-access-code">
      <label className="field"><span>Access code for {invite.name}</span>
        <input readOnly value={invite.code} autoComplete="off" onFocus={event => event.currentTarget.select()} />
      </label>
      <p className="muted small-text">Share this code privately. It’s shown once.</p>
      <div className="inline-actions">
        <Button type="button" className="button small" onClick={() => {
          if (!navigator.clipboard) { notify("Could not copy access code.", true); return; }
          void navigator.clipboard.writeText(invite.code).then(
            () => setCopied(true),
            () => { setCopied(false); notify("Could not copy access code.", true); },
          );
        }}>{copied ? "Copied" : "Copy code"}</Button>
        <Button type="button" className="button small" onClick={() => setInvite(null)}>Done</Button>
      </div>
    </div>}
    {viewers.loading && <p className="muted small-text" role="status">Loading viewers…</p>}
    {viewers.data?.items.length === 0 && <p className="muted small-text">No viewers added yet.</p>}
    {viewers.data?.items.length ? <ul className="viewer-access-list">
      {viewers.data.items.map(viewer => <li key={viewer.id}>
        <span className="viewer-role-icon"><Icon name="people" size={18} /></span>
        <span><strong>{viewer.name}</strong><small>Viewer</small></span>
        <Button type="button" className="button small" onClick={() => setRevoke(viewer)}
          aria-label={`Revoke access for ${viewer.name}`}>Revoke access</Button>
      </li>)}
    </ul> : null}
    <ConfirmDialog open={!!revoke} onClose={() => setRevoke(null)}
      title={`Revoke access for ${revoke?.name ?? "this viewer"}?`}
      description="Their code and current sessions will stop working."
      label="Revoke access" success="Viewer access revoked."
      onConfirm={async () => { if (revoke) await mutate(`/settings/viewers/${revoke.id}`, undefined, "DELETE"); }} />
  </section>;
}
