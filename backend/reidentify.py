"""Who is who: placing faces into people from the stored embeddings, all at once.

Scanning only detects faces, tracks them through videos and stores their embeddings; it does not
guess people one face at a time. Matching face by face against centres that move with every face
added lets one person's group drift and swallow others, and the result depends on scan order.
People are worked out here instead, over all faces together, with every human decision fixed:

* ``only_unassigned=True`` (after every scan): faces without a person are placed; nothing a person
  already has moves. New faces join an existing person they clearly match or form new people.
* ``only_unassigned=False`` ("Re-identify"): every face nobody decided on is placed again from scratch.

Steps:

1. Units. A video track (one person, seen continuously) is one unit with its mean embedding; a face
   that looks unlike the rest of its track (a tracker switch) becomes its own unit. Every photo face
   is a unit.
2. Anchors. Each person with confirmed faces gets a clean centre made from those faces only, matched
   at the matching threshold (measured on a real library: at 0.35 a person's own held-out faces were
   kept 92.6% while faces known to be someone else were pulled in 0.6%). A person with few confirmed
   faces has a noisy centre and needs a closer match. When only new faces are placed, every other
   existing person is an anchor too, at the strict new-person similarity.
3. A unit containing a face already decided for a person goes with that person. Otherwise it joins
   the anchor it matches best if the match reaches that anchor's floor and clearly beats the
   runner-up, unless one of its faces was rejected for that person, the person is already in that
   frame, or another unit seen at the same moment matched that person better.
4. The rest is grouped into new people: units are joined only as mutual nearest neighbours above a
   strict similarity, a join must also keep the two groups' centres alike (no chaining through
   look-alikes), and two units seen at the same time in the same video never become one person.
   Groups too small to trust stay unassigned.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field

import numpy as np

from .embeddings import EmbeddingStore

TRACK_OUTLIER = 0.25        # a face this unlike its track's mean is treated as its own unit
MARGIN = 0.05               # the best anchor must beat the runner-up by this much
CLUSTER_SIMILARITY = 0.55   # new people: mutual nearest units at least this alike
CLUSTER_CENTRE = 0.50       # ... and the two groups being joined must stay this alike as a whole
CLUSTER_NEIGHBOURS = 10
GROUP_JOIN = 0.60           # second pass: groups whose centres are this alike (and never on screen together) join
GROUP_JOIN_ROUNDS = 20
MIN_GROUP_FACES = 3         # smaller new groups stay unassigned
WEAK_QUANTILE = 0.25        # faces in the weakest quarter of recognition strength are 'weak'
WEAK_EXTRA = 0.05           # a unit of only weak faces needs this much more to join someone
MAX_LOOKS = 4               # a person keeps up to this many looks (front, side, lighting...)
MIN_LOOK_FACES = 5          # a look needs at least this many faces, so a stray face is never one
SMALL_ANCHOR = 50           # a person with fewer confirmed faces has a noisy centre ...
SMALL_ANCHOR_FLOOR = 0.50   # ... so faces must match it at least this well


@dataclass
class Unit:
    faces: list[int]                       # row indexes
    media: int
    frames: frozenset                      # frame times (None for a photo): one person, once per frame
    vector: np.ndarray = field(repr=False, default=None)


def human_confirmed(conn) -> set[int]:
    """Faces a person confirmed: moved by hand, "yes" in a review, kept with "Belongs here"."""
    ids = {r[0] for r in conn.execute("SELECT id FROM faces WHERE manual=1")}
    ids |= {r[0] for r in conn.execute("SELECT face_id FROM face_match_feedback WHERE correct=1")}
    for (undo,) in conn.execute("SELECT undo FROM audit_log WHERE action='faces.review' AND undone_at IS NULL AND summary LIKE '%: yes'"):
        ids |= {int(f["id"]) for f in json.loads(undo).get("faces", [])}
    for (undo,) in conn.execute("SELECT undo FROM audit_log WHERE action='people.keep' AND undone_at IS NULL"):
        data = json.loads(undo)
        ids |= {int(f) for f in data.get("kept", [])} | {int(f) for f in data.get("confirmed", [])}
    try:
        ids |= {r[0] for r in conn.execute("SELECT face_id FROM cleanup_kept")}
    except Exception:
        pass
    return ids


_human_confirmed = human_confirmed


def _unit_vector(X: np.ndarray, rows: list[int]) -> np.ndarray:
    v = X[rows].mean(0)
    return v / max(1e-9, float(np.linalg.norm(v)))


def _looks(X: np.ndarray, rows: list[int]) -> list[np.ndarray]:
    """A person's typical face plus up to MAX_LOOKS-1 other looks (spherical k-means over their
    faces): one average blurs a person seen from the front, the side, young and older, so their
    faces would match the average weakly and split off into new people."""
    centre = _unit_vector(X, rows)
    k = min(MAX_LOOKS, len(rows) // (MIN_LOOK_FACES * 4))
    if k < 2:
        return [centre]
    V = X[rows]
    # start from faces far apart from each other (farthest-point seeding), then refine
    seeds = [int(np.argmin(V @ centre))]
    for _ in range(1, k):
        nearest = np.max(V @ V[seeds].T, axis=1)
        seeds.append(int(np.argmin(nearest)))
    C = V[seeds].copy()
    for _ in range(8):
        labels = np.argmax(V @ C.T, axis=1)
        for j in range(k):
            members = V[labels == j]
            if len(members):
                c = members.mean(0)
                C[j] = c / max(1e-9, float(np.linalg.norm(c)))
    labels = np.argmax(V @ C.T, axis=1)
    looks = [centre]
    for j in range(k):
        if int((labels == j).sum()) >= MIN_LOOK_FACES:
            looks.append(C[j])
    return looks


def _frame(timestamp):
    return None if timestamp is None else round(float(timestamp), 2)


def tuned_thresholds(conn) -> tuple[float, float, float]:
    """(cluster similarity, cluster centre, group join) for new people. Similarity scales differ
    between face models: they can be set per library (settings people_cluster_similarity /
    people_group_join), calibrated for the model in use."""
    similarity, centre, join = CLUSTER_SIMILARITY, CLUSTER_CENTRE, GROUP_JOIN
    try:
        tuned = dict(conn.execute("SELECT key, value FROM settings WHERE key IN "
                                  "('people_cluster_similarity','people_group_join')").fetchall())
    except Exception:
        tuned = {}
    if "people_cluster_similarity" in tuned:
        similarity = float(json.loads(tuned["people_cluster_similarity"]))
        centre = similarity - 0.05
    if "people_group_join" in tuned:
        join = float(json.loads(tuned["people_group_join"]))
    return similarity, centre, join


def face_strength(conn, face_ids: list[int]) -> tuple[np.ndarray, np.ndarray | None]:
    """Recognition strength per face (the recognizer's raw embedding norm): (weights, weak mask).
    Faces in the weakest quarter for this model (over the whole library) are 'weak': 6-9x more often
    missed and, with stronger models, mixed up twice as often. ``weak`` is None when fewer than 200
    faces have a stored strength (then every face counts as ordinary)."""
    W = np.ones(len(face_ids), dtype=np.float32)
    weak = np.zeros(len(face_ids), dtype=bool)
    try:
        model = (conn.execute("SELECT model FROM face_signal GROUP BY model ORDER BY COUNT(*) DESC LIMIT 1").fetchone() or [None])[0]
        norms = {fid: n for fid, n in conn.execute("SELECT face_id, norm FROM face_signal WHERE model IS ?", (model,))}
    except Exception:
        norms = {}
    if len(norms) < 200:
        return W, None
    values = np.array(list(norms.values()), dtype=np.float32)
    low, mid = float(np.quantile(values, WEAK_QUANTILE)), float(np.median(values))
    for i, face_id in enumerate(face_ids):
        n = norms.get(face_id)
        if n is not None:
            weak[i] = n < low
            W[i] = float(np.clip(n / max(mid, 1e-6), 0.3, 1.5))
    return W, weak


def build_units(rows, X: np.ndarray, W: np.ndarray) -> list[Unit]:
    """Step 1. ``rows``: (id, person_id, review_state, media_id, track_id, timestamp, ...). A video
    track is one unit with its (strength-weighted) mean embedding; a face unlike the rest of its track
    (a tracker switch) is its own unit; every photo face is a unit."""
    by_track: dict[tuple, list[int]] = {}
    units: list[Unit] = []
    for i, r in enumerate(rows):
        if r[4] is not None and r[5] is not None:
            by_track.setdefault((r[3], r[4]), []).append(i)
        else:
            units.append(Unit([i], r[3], frozenset([_frame(r[5])])))
    for (media, _), members in by_track.items():
        mean = _unit_vector(X, members)
        core = [i for i in members if float(X[i] @ mean) >= TRACK_OUTLIER] or members
        for i in members:
            if i not in core:
                units.append(Unit([i], media, frozenset([_frame(rows[i][5])])))
        units.append(Unit(core, media, frozenset(_frame(rows[i][5]) for i in core)))
    for unit in units:
        v = (X[unit.faces] * W[unit.faces, None]).sum(0)   # stronger faces count more
        unit.vector = v / max(1e-9, float(np.linalg.norm(v)))
    return units


def _nearest_group_centres(centres, checkpoint=None, block_size=512):
    """Exact nearest groups using bounded tiles and earliest-index tie breaking."""
    count = len(centres)
    best_ids = np.zeros(count, dtype=np.intp)
    best_scores = np.full(count, -np.inf, dtype=centres.dtype)
    for start in range(0, count, block_size):
        end = min(start + block_size, count)
        rows = np.arange(start, end)
        for col_start in range(0, count, block_size):
            col_end = min(col_start + block_size, count)
            scores = centres[start:end] @ centres[col_start:col_end].T
            overlap = rows[(rows >= col_start) & (rows < col_end)]
            scores[overlap - start, overlap - col_start] = -np.inf
            columns = scores.argmax(axis=1)
            values = scores[rows - start, columns]
            better = values > best_scores[rows]
            best_ids[rows[better]] = columns[better] + col_start
            best_scores[rows[better]] = values[better]
        if checkpoint:
            checkpoint()
    return best_ids, best_scores


def group_units(units: list[Unit], loose: list[int], stats: dict, checkpoint=None,
                thresholds: tuple[float, float, float] | None = None) -> list[list[int]]:
    """Step 4. Group the units ``loose`` (indexes into ``units``) into people: mutual nearest
    neighbours above CLUSTER_SIMILARITY, a join must keep both groups' centres CLUSTER_CENTRE alike
    (no chaining through look-alikes), units seen at the same moment of the same photo or video are
    never joined, then whole groups that are each other's closest (GROUP_JOIN) are joined. Returns
    groups as lists of positions in ``loose``. ``thresholds``: (similarity, centre, join), default
    the module's (as tuned by ``plan``)."""
    similarity, centre_floor, join = thresholds or (CLUSTER_SIMILARITY, CLUSTER_CENTRE, GROUP_JOIN)
    V = np.stack([units[u].vector for u in loose])
    n = len(loose)
    k = min(CLUSTER_NEIGHBOURS + 1, n)
    neighbours = np.zeros((n, k), dtype=np.int64)
    sims = np.zeros((n, k), dtype=np.float32)
    for start in range(0, n, 2048):
        block = V[start:start + 2048] @ V.T
        top = np.argpartition(-block, k - 1, axis=1)[:, :k]
        neighbours[start:start + len(block)] = top
        sims[start:start + len(block)] = np.take_along_axis(block, top, axis=1)
        if checkpoint:
            checkpoint()
    near = [set(neighbours[i].tolist()) for i in range(n)]
    edges = []
    for i in range(n):
        for j, s in zip(neighbours[i], sims[i]):
            j = int(j)
            if j > i and s >= similarity and i in near[j]:
                edges.append((float(s), i, j))
    edges.sort(reverse=True)
    parent = list(range(n))
    weight = [len(units[loose[i]].faces) for i in range(n)]
    sums = [V[i] * weight[i] for i in range(n)]
    spans = [{units[loose[i]].media: set(units[loose[i]].frames)} for i in range(n)]

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def overlap(a: dict, b: dict) -> bool:
        if len(a) > len(b):
            a, b = b, a
        return any(media in b and not frames.isdisjoint(b[media]) for media, frames in a.items())

    for _, i, j in edges:
        a, b = find(i), find(j)
        if a == b or overlap(spans[a], spans[b]):
            continue
        ca, cb = sums[a], sums[b]
        if float(ca @ cb) / max(1e-9, float(np.linalg.norm(ca) * np.linalg.norm(cb))) < centre_floor:
            stats["chains_refused"] = stats.get("chains_refused", 0) + 1
            continue
        parent[b] = a
        sums[a] = ca + cb
        for media, frames in spans[b].items():
            spans[a].setdefault(media, set()).update(frames)
        spans[b] = {}
    # Second pass: whole groups that are mutually each other's closest group, alike as a whole and
    # never on screen at the same time, are one person split by pose or lighting.
    for _ in range(GROUP_JOIN_ROUNDS):
        roots = sorted({find(i) for i in range(n)})
        if len(roots) < 2:
            break
        G = np.stack([sums[r] / max(1e-9, float(np.linalg.norm(sums[r]))) for r in roots])
        joined = 0
        best, best_scores = _nearest_group_centres(G, checkpoint)
        for a_i, b_i in enumerate(best):
            if a_i >= b_i or best[b_i] != a_i or best_scores[a_i] < join:
                continue
            a, b = find(roots[a_i]), find(roots[int(b_i)])
            if a == b or overlap(spans[a], spans[b]):
                continue
            parent[b] = a
            sums[a] = sums[a] + sums[b]
            for media, frames in spans[b].items():
                spans[a].setdefault(media, set()).update(frames)
            spans[b] = {}
            joined += 1
        stats["groups_joined"] = stats.get("groups_joined", 0) + joined
        if checkpoint:
            checkpoint()
        if not joined:
            break
    groups: dict[int, list[int]] = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(i)
    return list(groups.values())


def plan(conn, embeddings_path, threshold: float, human: set[int] | None = None, checkpoint=None,
         only_unassigned: bool = False) -> dict:
    """Compute the new placement without changing anything. ``conn`` is a sqlite3 connection."""
    rows = conn.execute("""SELECT f.id, f.person_id, f.review_state, f.media_id, f.track_id, f.timestamp, f.embedding_offset, f.embedding_sha
        FROM faces f JOIN media m ON m.id=f.media_id
        WHERE f.deleted_at IS NULL AND m.deleted_at IS NULL AND m.missing=0 ORDER BY f.id""").fetchall()
    stats = {"faces": len(rows), "only_unassigned": only_unassigned}
    # Similarity scales differ between face models: the new-people thresholds can be set per library
    # (settings people_cluster_similarity / people_group_join), calibrated for the model in use.
    global CLUSTER_SIMILARITY, CLUSTER_CENTRE, GROUP_JOIN
    CLUSTER_SIMILARITY, CLUSTER_CENTRE, GROUP_JOIN = tuned_thresholds(conn)
    stats["cluster_similarity"] = CLUSTER_SIMILARITY
    if not rows:
        return {"changes": [], "stats": {**stats, "changed_faces": 0, "moved_to_another_person": 0}}
    try:
        with EmbeddingStore(embeddings_path, read_only=True) as store:
            vectors, valid = store.read_many([row[6] for row in rows], [row[7] for row in rows])
    except FileNotFoundError:
        return {"changes": [], "stats": {**stats, "invalid_embeddings": len(rows),
                                        "changed_faces": 0, "moved_to_another_person": 0}}
    stats["invalid_embeddings"] = int((~valid).sum())
    rows = [row for row, usable in zip(rows, valid) if usable]
    if not rows:
        return {"changes": [], "stats": {**stats, "changed_faces": 0, "moved_to_another_person": 0}}
    X = vectors[valid]
    human = human_confirmed(conn) if human is None else human
    confirmed = [r[0] in human and r[2] == "confirmed" and r[1] is not None for r in rows]
    if only_unassigned:
        fixed = [r[1] is not None or r[2] == "rejected" for r in rows]
    else:
        fixed = [confirmed[i] or r[2] == "rejected" for i, r in enumerate(rows)]
    free_count = sum(1 for f in fixed if not f)
    stats["kept_as_decided"] = len(rows) - free_count
    if not free_count:
        return {"changes": [], "stats": {**stats, "changed_faces": 0, "moved_to_another_person": 0}}
    rejections: dict[int, set] = {}
    for face_id, person_id in conn.execute("SELECT face_id, person_id FROM rejections"):
        rejections.setdefault(face_id, set()).add(person_id)
    excluded: dict[int, set] = {}
    for person_id, media_id in conn.execute("SELECT person_id, media_id FROM exclusions"):
        excluded.setdefault(media_id, set()).add(person_id)

    # Recognition strength per face (the recognizer's raw embedding norm, #5): faces in the weakest
    # quarter for this model are 6-9x more often missed and, with stronger models, mix people up
    # twice as often. Faces without a stored strength count as ordinary.
    W, weak = face_strength(conn, [r[0] for r in rows])
    if weak is not None:
        stats["weak_faces"] = int(weak.sum())
    else:
        weak = np.zeros(len(rows), dtype=bool)

    def strong(members: list[int]) -> list[int]:
        kept = [i for i in members if not weak[i]]
        return kept if len(kept) >= MIN_GROUP_FACES else members

    # 1. units
    units = build_units(rows, X, W)
    if checkpoint:
        checkpoint()

    # 2. anchors
    confirmed_rows: dict[int, list[int]] = {}
    for i, r in enumerate(rows):
        if confirmed[i]:
            confirmed_rows.setdefault(int(r[1]), []).append(i)
    anchor_ids, centres, floors = [], [], []
    for p, members in sorted(confirmed_rows.items()):
        anchor_ids.append(p)
        centres.append(_looks(X, strong(members)))
        floors.append(threshold if len(members) >= SMALL_ANCHOR else max(threshold, SMALL_ANCHOR_FLOOR))
    stats["anchors"] = len(anchor_ids)
    fixed_rows: dict[int, list[int]] = {}
    for i, r in enumerate(rows):
        if fixed[i] and r[1] is not None and r[2] != "rejected":
            fixed_rows.setdefault(int(r[1]), []).append(i)
    if only_unassigned:
        for p, members in sorted(fixed_rows.items()):
            if p not in confirmed_rows and len(members) >= MIN_GROUP_FACES:
                anchor_ids.append(p)
                centres.append(_looks(X, strong(members)))
                floors.append(max(threshold, CLUSTER_SIMILARITY))
        stats["existing_people"] = len(anchor_ids) - stats["anchors"]
    # Every look of every anchor, with the anchor it belongs to; an anchor's score is its best look.
    look_owner = np.array([k for k, looks in enumerate(centres) for _ in looks], dtype=np.int64)
    A = np.stack([v for looks in centres for v in looks]) if centres else np.zeros((0, 512), np.float32)
    stats["anchor_looks"] = int(len(A))
    F = np.asarray(floors, dtype=np.float32)

    def anchor_scores(vector):
        raw = A @ vector
        best = np.full(len(centres), -1.0, dtype=np.float32)
        np.maximum.at(best, look_owner, raw)
        return best
    # where each person already is (a person appears once per moment)
    present: dict[int, dict[int, set]] = {}
    for p, members in fixed_rows.items():
        for i in members:
            present.setdefault(p, {}).setdefault(rows[i][3], set()).add(_frame(rows[i][5]))

    def already_there(person, unit) -> bool:
        return not unit.frames.isdisjoint(present.get(person, {}).get(unit.media, ()))

    placement: dict[int, tuple[object, float]] = {}   # row -> (person id or ("new", k) or None, score)
    stats["units"] = len(units)
    loose: list[int] = []
    candidates: list = []
    for u_index, unit in enumerate(units):
        free = [i for i in unit.faces if not fixed[i]]
        if not free:
            continue
        # a unit holding a face already decided for a person goes with that person
        owners = {int(rows[i][1]) for i in unit.faces if fixed[i] and rows[i][1] is not None and rows[i][2] != "rejected"}
        if len(owners) == 1:
            owner = owners.pop()
            if not any(owner in rejections.get(rows[i][0], ()) for i in free) and owner not in excluded.get(unit.media, ()):
                for i in free:
                    placement[i] = (owner, round(float(X[i] @ unit.vector), 4))
                stats["joined_their_track"] = stats.get("joined_their_track", 0) + len(free)
                continue
        if len(A):
            scores = anchor_scores(unit.vector)
            blocked = excluded.get(unit.media, set())
            for k in np.flatnonzero(scores >= F - MARGIN):
                p = anchor_ids[int(k)]
                if p in blocked or any(p in rejections.get(rows[i][0], ()) for i in free) or already_there(p, unit):
                    scores[k] = -1.0
            order = np.argsort(-scores)
            best = float(scores[order[0]])
            second = float(scores[order[1]]) if len(order) > 1 else -1.0
            all_weak = bool(weak[free].all())
            need = float(F[order[0]]) + (WEAK_EXTRA if all_weak else 0.0)
            if best >= need and best - second >= MARGIN + (WEAK_EXTRA if all_weak else 0.0):
                candidates.append((best, u_index, anchor_ids[int(order[0])], free))
                continue
        loose.append(u_index)
    # Of two units seen at the same moment that matched the same person, only the closer one keeps it.
    taken: dict[tuple[int, int], set] = {}
    for best, u_index, person, free in sorted(candidates, key=lambda c: -c[0]):
        unit = units[u_index]
        spans = taken.setdefault((person, unit.media), set())
        if not unit.frames.isdisjoint(spans):
            stats["same_moment_conflicts"] = stats.get("same_moment_conflicts", 0) + 1
            loose.append(u_index)
            continue
        spans |= unit.frames
        for i in free:
            placement[i] = (person, round(best, 4))
        stats["matched_to_people"] = stats.get("matched_to_people", 0) + len(free)
    if checkpoint:
        checkpoint()

    # 4. new people from the rest
    new_groups: list[list[int]] = []
    if loose:
        groups = group_units(units, loose, stats, checkpoint)
        for members in groups:
            faces = [f for i in members for f in units[loose[i]].faces if not fixed[f]]
            # A group of only weak faces is not trusted to be a new person: they stay unknown.
            if len(faces) >= MIN_GROUP_FACES and not bool(weak[faces].all()):
                new_groups.append(faces)
            else:
                for f in faces:
                    placement[f] = (None, 0.0)
        for k_group, faces in enumerate(new_groups):
            centre = _unit_vector(X, faces)
            for f in faces:
                placement[f] = (("new", k_group), round(float(X[f] @ centre), 4))

    # Keep ids stable: a new group takes the id of the old unnamed person most of its faces came from
    # (each old id used once, never one that keeps faces or has a name).
    named = {r[0] for r in conn.execute("SELECT id FROM people WHERE name IS NOT NULL AND trim(name)!=''")}
    used = set(anchor_ids) | named | set(fixed_rows)
    reused = 0
    for k_group, faces in sorted(enumerate(new_groups), key=lambda g: -len(g[1])):
        counts: dict[int, int] = {}
        for f in faces:
            if rows[f][1] is not None:
                counts[int(rows[f][1])] = counts.get(int(rows[f][1]), 0) + 1
        for old_id, c in sorted(counts.items(), key=lambda x: -x[1]):
            if old_id not in used and c * 2 >= len(faces):
                used.add(old_id)
                reused += 1
                for f in faces:
                    placement[f] = (old_id, placement[f][1])
                break
    stats["new_people"] = len(new_groups) - reused
    stats["new_people_reusing_old_id"] = reused
    stats["faces_in_new_people"] = sum(len(g) for g in new_groups)
    stats["unassigned"] = sum(1 for p, _ in placement.values() if p is None)

    # Only real changes are returned: a face that ends up where it already was is left alone.
    changes = []
    for i, (target, score) in placement.items():
        r = rows[i]
        if target == r[1] and r[2] == "unreviewed":
            continue
        changes.append({"id": int(r[0]), "before": [r[1], r[2]], "after": target, "score": score})
    stats["changed_faces"] = len(changes)
    stats["moved_to_another_person"] = sum(1 for c in changes if c["after"] != c["before"][0])
    return {"changes": changes, "stats": {**stats}}
