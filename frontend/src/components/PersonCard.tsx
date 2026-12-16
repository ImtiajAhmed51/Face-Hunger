import { useId } from "react";
import { Link } from "react-router-dom";
import { number } from "../api";
import { faceThumb } from "../lib/faceThumb";
import type { Person } from "../types";
import { Icon } from "./Icon";
import { Badge, Thumbnail } from "./ui";

export function PersonCard({ person, selecting, selected, onToggle, tabIndex = 0 }: {
  person: Person; selecting?: boolean; selected?: boolean; onToggle?: () => void; tabIndex?: number;
}) {
  const titleId = useId();
  const statsId = useId();
  const reviewId = useId();
  const content = (
    <>
      <div className={`person-portrait-wrap${selected ? " selected" : ""}`}>
        <div className={`person-portrait${selected ? " selected" : ""}`}>
          <Thumbnail
            src={person.representative_face_id ? faceThumb(person.representative_face_id) : null}
            alt=""
            icon="people"
          />
        </div>
        {!!person.unreviewed_count && (
          <span id={reviewId} className="person-review-label">
            <Badge tone="amber">{number(person.unreviewed_count)} to review</Badge>
          </span>
        )}
        {selecting && (
          <span className="person-check" aria-hidden="true">
            {selected && <Icon name="check" size={16} />}
          </span>
        )}
      </div>
      <div className="person-caption">
        <h2 id={titleId}>{person.display_name}</h2>
        <span className="person-stats" id={statsId} title={`${number(person.face_count)} faces · ${number(person.photo_count)} photos · ${number(person.video_count)} videos`}>
          <span>{number(person.face_count)} faces</span>
          {(person.photo_count > 0 || person.video_count > 0) && (
            <span className="person-media">
              {person.photo_count > 0 && <span><Icon name="photo" size={12} />{number(person.photo_count)}<span className="sr-only"> photos</span></span>}
              {person.video_count > 0 && <span><Icon name="video" size={12} />{number(person.video_count)}<span className="sr-only"> videos</span></span>}
            </span>
          )}
        </span>
      </div>
    </>
  );
  const className = `person-card${selecting ? " is-selecting" : ""}${selected ? " is-selected" : ""}`;
  const describedBy = `${statsId}${person.unreviewed_count ? ` ${reviewId}` : ""}`;
  if (selecting) {
    return (
      <button type="button" className={className} tabIndex={tabIndex} aria-pressed={!!selected}
        onClick={() => onToggle?.()} aria-labelledby={titleId} aria-describedby={describedBy}>
        {content}
      </button>
    );
  }
  return (
    <Link className={className} to={`/people/${person.id}`} tabIndex={tabIndex}
      aria-labelledby={titleId} aria-describedby={describedBy}>
      {content}
    </Link>
  );
}
