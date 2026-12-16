import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/primitives/button";
import { mutate, number } from "../api";
import { useAction } from "../context";
import { useResource } from "../hooks";
import { faceThumb } from "../lib/faceThumb";
import type { Person } from "../types";
import { MergePlanDialog, type PlannedMerge } from "./MergePreview";
import { Badge, Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "./ui";

type Pair = { a: Person; b: Person; similarity: number; confidence: "high" | "medium" | "low" };
type Candidate = { person: Person; similarity: number; confidence: Pair["confidence"] };
const rank = { high: 0, medium: 1, low: 2 };

/** Group direct suggestions around a profile. A chain of matches is not identity evidence. */
function groupPairs(pairs: Pair[]) {
  const groups = new Map<number, { target: Person; candidates: Candidate[] }>();
  const links = new Map<number, number>();
  for (const { a, b } of pairs) {
    links.set(a.id, (links.get(a.id) ?? 0) + 1);
    links.set(b.id, (links.get(b.id) ?? 0) + 1);
  }
  for (const pair of [...pairs].sort((a, b) => rank[a.confidence] - rank[b.confidence] || b.similarity - a.similarity)) {
    const { a, b } = pair;
    const order = Number(!!b.name) - Number(!!a.name) || links.get(b.id)! - links.get(a.id)!
      || b.face_count - a.face_count || a.id - b.id;
    const [target, candidate] = order > 0 ? [b, a] : [a, b];
    const group = groups.get(target.id) ?? { target, candidates: [] };
    group.candidates.push({ person: candidate, similarity: pair.similarity, confidence: pair.confidence });
    groups.set(target.id, group);
  }
  // A pair already shown together in a larger group needs no second card.
  const shown = new Set<string>();
  const pairKey = (a: number, b: number) => `${Math.min(a, b)}:${Math.max(a, b)}`;
  return [...groups.values()].flatMap(({ target, candidates }) => {
    const fresh = candidates.filter(({ person }) => !shown.has(pairKey(target.id, person.id)));
    if (!fresh.length) return [];
    const ids = [target.id, ...fresh.map(({ person }) => person.id)];
    for (const [i, left] of ids.entries()) {
      for (const right of ids.slice(i + 1)) shown.add(pairKey(left, right));
    }
    return [{ target, candidates: fresh }];
  });
}

export function PeopleAttention() {
  const suggestions = useResource<{ items: Pair[] }>("/same-person");
  const groups = useMemo(() => groupPairs(suggestions.data?.items ?? []), [suggestions.data]);
  const [plan, setPlan] = useState<PlannedMerge[] | null>(null);
  return (
    <section className="collection people-attention" aria-labelledby="people-attention-heading">
      <h2 id="people-attention-heading">Possible duplicate profiles</h2>
      <p className="muted small-text">Select profiles that look like the person shown. You can compare more face samples before merging.</p>
      <ErrorNotice error={suggestions.error} retry={suggestions.reload} />
      {suggestions.loading && <GallerySkeleton label="Looking for matching profiles" />}
      {!suggestions.error && suggestions.data && !groups.length && (
        <Empty icon="people" title="No duplicate suggestions"
          description="New suggestions can appear as you scan and review more faces." />
      )}
      <ul className="same-person-list">
        {groups.map(({ target, candidates }) => (
          <AttentionGroup key={`${target.id}:${candidates.map(c => c.person.id).join(",")}`}
            target={target} candidates={candidates} busy={suggestions.refreshing || !!suggestions.error} onSeparated={suggestions.reload}
            onPreview={sources => setPlan(sources.map(source => ({ source, target })))} />
        ))}
      </ul>
      {plan && (
        <MergePlanDialog merges={plan} title={`Preview merge into ${plan[0].target.display_name}`}
          onClose={() => setPlan(null)} onDone={() => setPlan(null)} />
      )}
    </section>
  );
}

function AttentionGroup({ target, candidates, busy, onPreview, onSeparated }: {
  target: Person; candidates: Candidate[]; busy: boolean; onPreview: (people: Person[]) => void; onSeparated: () => void;
}) {
  const action = useAction();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  return (
    <li>
      <Profile person={target} detail="Keep this profile" />
      <ErrorNotice error={action.error} />
      <ul className="attention-candidates" aria-label={`Possible matches for ${target.display_name}`}>
        {candidates.map(({ person, similarity, confidence }) => (
          <li key={person.id}>
            <input type="checkbox" checked={selected.has(person.id)}
              aria-label={`Select ${person.display_name} for merge`}
              onChange={() => setSelected(current => {
                const next = new Set(current);
                if (next.has(person.id)) next.delete(person.id); else next.add(person.id);
                return next;
              })} />
            <Profile person={person} detail={`${Math.round(similarity * 100)}% similarity`} />
            {confidence === "high" && <Badge tone="teal">Strong match</Badge>}
            <Button className="button small" disabled={busy || action.busy}
              aria-label={`Mark ${person.display_name} and ${target.display_name} as different people`}
              onClick={() => void action.run(async () => {
                await mutate("/cleanup/separate", { person_a: target.id, person_b: person.id });
                onSeparated();
              }, undefined, false)}>Not the same</Button>
          </li>
        ))}
      </ul>
      <div className="same-person-actions">
        <Button className="button small primary" disabled={busy || action.busy || !selected.size}
          onClick={() => onPreview(candidates.filter(({ person }) => selected.has(person.id)).map(({ person }) => person))}>
          Preview merge{selected.size ? ` (${selected.size})` : ""}
        </Button>
      </div>
    </li>
  );
}

function Profile({ person, detail }: { person: Person; detail: string }) {
  return (
    <Link className="same-person-side" to={`/people/${person.id}`}>
      <Thumbnail src={person.representative_face_id ? faceThumb(person.representative_face_id) : null} alt="" icon="people" />
      <span><strong>{person.display_name}</strong><small>{number(person.face_count)} faces · {detail}</small></span>
    </Link>
  );
}
