import { useEffect, useId, useMemo, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { number } from "../../api";
import type { Edit } from "../../editGeometry";
import { useResource } from "../../hooks";
import type { Face, MediaDetail } from "../../types";
import { Icon } from "../Icon";

interface Subject {
  id: number;
  face_id: number | null;
  person_id: number | null;
  path: string;
  halo?: string;
  halo_box?: [number, number, number, number];
}

interface WaveContour {
  path: string;
  length: number;
}

interface SubjectSceneResponse {
  items: Subject[];
  waves?: WaveContour[];
  scene_halo?: string | null;
  scene_box?: [number, number, number, number] | null;
}

const EMPTY_SUBJECTS: Subject[] = [];
const EMPTY_WAVES: WaveContour[] = [];
const WAVE_ARC = 32;

function avatarFaces(faces: Face[], isVideo: boolean) {
  const avatars = new Map<string, Face>();
  for (const face of faces) {
    if (face.deleted_at || face.excluded || face.review_state === "rejected") continue;
    const key = face.person_id !== null ? `person-${face.person_id}`
      : isVideo && face.track_id != null ? `track-${face.track_id}` : `face-${face.id}`;
    const previous = avatars.get(key);
    if (!previous || (isVideo && face.timestamp !== null && previous.timestamp === null) || face.detection > previous.detection) {
      avatars.set(key, face);
    }
  }
  // Named people appear first (with their cover thumbnail), followed by unnamed faces (with ? badge).
  return [...avatars.values()].sort((a, b) => Number(Boolean(b.person_named)) - Number(Boolean(a.person_named)));
}

export function SubjectLift({ media, stage, visible, edit, onWake, onDockHover, onOpenPerson, onShowPeople }: {
  media: MediaDetail;
  stage: RefObject<HTMLDivElement | null>;
  visible: boolean;
  edit?: Edit;
  onWake: () => void;
  onDockHover: (over: boolean) => void;
  onOpenPerson: (personId: number, faceId: number) => void;
  onShowPeople: () => void;
}) {
  const isVideo = media.kind === "video";
  const baseId = useId();
  const waveMaskId = `${baseId}-wave-mask`;
  const waveBlurId = `${baseId}-wave-blur`;
  const crop = edit?.crop;
  // Rotate in normalized source coordinates, then flip and map the saved crop to the canvas.
  const transform = edit && `${crop ? `scale(${1 / crop.w} ${1 / crop.h}) translate(${-1000 * crop.x} ${-1000 * crop.y}) ` : ""}translate(500 500) scale(${edit.flip_h ? -1 : 1} ${edit.flip_v ? -1 : 1}) rotate(${edit.rotation}) translate(-500 -500)`;
  const avatars = useMemo(() => avatarFaces(media.faces, isVideo), [media.faces, isVideo]);
  const dockAvatars = isVideo ? avatars.filter(face => face.person_named) : avatars;
  const unnamedCount = avatars.length - dockAvatars.length;
  const result = useResource<SubjectSceneResponse>(isVideo ? null : `/media/${media.id}/subject-masks`);
  const subjects = result.data?.items ?? EMPTY_SUBJECTS;
  const waves = useMemo(() => {
    if (result.data?.waves && result.data.waves.length > 0) return result.data.waves;
    return subjects.length > 0 ? subjects.map(s => ({ path: s.path, length: 2600 })) : EMPTY_WAVES;
  }, [result.data?.waves, subjects]);
  const sceneHalo = result.data?.scene_halo ?? null;
  const sceneBox = result.data?.scene_box ?? null;

  const dockTouch = useRef<{ x: number; y: number; dragged: boolean }>({ x: 0, y: 0, dragged: false });

  useEffect(() => () => onDockHover(false), [onDockHover]);

  // Continuous clockwise wave timing:
  // - Single unified contour (1 person or touching group): seamless periodic 0 -> -100 loop (~4.6s - 5.8s).
  // - Multiple separate contours: sequential left-to-right clockwise sweep across each person.
  const waveCount = waves.length;
  const totalLen = waves.reduce((sum, w) => sum + (w.length || 2600), 0);
  const cycleSec = waveCount <= 1
    ? Math.min(6.2, Math.max(4.4, totalLen / 575))
    : Math.min(9.5, Math.max(5.4, totalLen / 620));
  const seqArc = 110;
  const seqPathLen = waveCount > 1 ? Math.max(80, Math.round(1000 / waveCount) - seqArc) : 100;

  const hasSceneHalo = Boolean(sceneHalo && sceneBox && sceneBox.length >= 4);

  return <>
    {!isVideo && <svg className="pv-subject-overlay" aria-hidden="true" viewBox="0 0 1000 1000" preserveAspectRatio="none">
      <defs>
        {waveCount > 0 && (
          <>
            <filter id={waveBlurId} filterUnits="userSpaceOnUse" x="-180" y="-180" width="1360" height="1360" colorInterpolationFilters="sRGB">
              <feGaussianBlur stdDeviation="26" />
            </filter>
            <mask id={waveMaskId} maskUnits="userSpaceOnUse" x="-180" y="-180" width="1360" height="1360">
              <g filter={`url(#${waveBlurId})`}>
                {waves.map((w, idx) => {
                  if (waveCount === 1) {
                    return (
                      <path key={idx} className="pv-subject-wave-band" d={w.path} pathLength={100}
                        style={{
                          strokeDasharray: `${WAVE_ARC} ${100 - WAVE_ARC}`,
                          animationDuration: `${cycleSec.toFixed(2)}s`,
                        }} />
                    );
                  }
                  const delay = -cycleSec * (((waveCount - idx) % waveCount) / waveCount);
                  return (
                    <path key={idx} className="pv-subject-wave-band pv-subject-wave-seq" d={w.path} pathLength={seqPathLen}
                      style={{
                        strokeDasharray: `${seqArc} ${1000 - seqArc}`,
                        animationDuration: `${cycleSec.toFixed(2)}s`,
                        animationDelay: `${delay.toFixed(3)}s`,
                      }} />
                  );
                })}
              </g>
            </mask>
          </>
        )}
        {!hasSceneHalo && subjects.length > 0 && (
          <mask id={`${baseId}-scene-cut`} maskUnits="userSpaceOnUse" x="-140" y="-140" width="1280" height="1280">
            <rect x="-140" y="-140" width="1280" height="1280" fill="white" />
            {subjects.map(s => <path key={s.id} d={s.path} fill="black" />)}
          </mask>
        )}
      </defs>
      <g transform={transform}>
        {waveCount > 0 && (
          <g className="pv-subject-ambient" mask={`url(#${waveMaskId})`}>
            {hasSceneHalo && sceneBox ? (
              <image className="pv-subject-scene-halo" href={sceneHalo!}
                x={sceneBox[0]} y={sceneBox[1]} width={sceneBox[2]} height={sceneBox[3]}
                preserveAspectRatio="none" />
            ) : (
              <g mask={`url(#${baseId}-scene-cut)`}>
                {waves.map((w, idx) => (
                  <path key={idx} className="pv-subject-edge is-visible" d={w.path} vectorEffect="non-scaling-stroke" />
                ))}
              </g>
            )}
          </g>
        )}
      </g>
    </svg>}
    {stage.current && avatars.length > 0 && createPortal(
      <div className={`pv-subject-dock${isVideo ? " pv-subject-dock-video" : ""}${visible ? "" : " pv-subject-dock-hidden"}`}
        role="group" aria-label="Detected people" aria-hidden={!visible} inert={!visible}
        onMouseEnter={() => onDockHover(true)} onMouseLeave={() => onDockHover(false)}
        onTouchStart={event => {
          event.stopPropagation();
          const t = event.touches[0];
          dockTouch.current = { x: t?.clientX ?? 0, y: t?.clientY ?? 0, dragged: false };
        }}
        onTouchMove={event => {
          event.stopPropagation();
          const t = event.touches[0];
          if (t && Math.hypot(t.clientX - dockTouch.current.x, t.clientY - dockTouch.current.y) > 8) {
            dockTouch.current.dragged = true;
          }
        }}
        onTouchEnd={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}>
        {dockAvatars.map((face, index) => {
          const named = Boolean(face.person_named);
          const name = face.person_id === null ? `Unassigned face ${index + 1}` : face.display_name;
          const thumbId = named && face.person_face_id ? face.person_face_id : face.id;
          return <button key={face.id} type="button"
            className="pv-subject-avatar"
            title={name}
            aria-label={face.person_id !== null ? `Open ${name}` : name}
            onFocus={() => onWake()}
            onClick={event => {
              event.stopPropagation();
              if (dockTouch.current.dragged) {
                dockTouch.current.dragged = false;
                return;
              }
              if (face.person_id !== null) onOpenPerson(face.person_id, face.id);
            }}>
            <span className="pv-subject-avatar-ring">
              <Icon name="people" size={18} />
              <img src={`/api/faces/${thumbId}/thumbnail`} alt="" loading="lazy" draggable={false}
                onError={event => {
                  const img = event.currentTarget;
                  if (thumbId !== face.id && !img.dataset.fallback) {
                    img.dataset.fallback = "1";
                    img.src = `/api/faces/${face.id}/thumbnail`;
                  } else {
                    img.hidden = true;
                  }
                }} />
            </span>
            {!named && <span className="pv-subject-avatar-badge" aria-hidden="true">?</span>}
          </button>;
        })}
        {unnamedCount > 0 && (
          <button type="button" className="pv-unnamed-people" aria-label={`View ${number(unnamedCount)} unnamed ${unnamedCount === 1 ? "face" : "faces"}`}
            onClick={() => {
              if (dockTouch.current.dragged) {
                dockTouch.current.dragged = false;
                return;
              }
              onShowPeople();
            }}>
            +{number(unnamedCount)}
          </button>
        )}
      </div>, stage.current)}
  </>;
}
