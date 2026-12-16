import { mutate } from './api';

/** Server-side audited actions return an audit_id; undoing replays the stored inverse. */
export const undoAudit = (auditId: number) => () => mutate(`/audit/${auditId}/undo`);

/** One undo for several audited steps of a single action: undone newest first. */
export const undoAudits = (auditIds: number[]) => async () => {
  for (const id of [...auditIds].reverse()) await mutate(`/audit/${id}/undo`);
};

export interface Audited { audit_id: number }
