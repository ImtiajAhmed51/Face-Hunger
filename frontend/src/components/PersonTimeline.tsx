import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { number } from "../api";
import { useViewer } from "../contexts/ViewerContext";
import { useResource } from "../hooks";
import { faceThumb } from "../lib/faceThumb";
import { monthRange, yearBars, type TimelineYear } from "../lib/timelineView";
import { Icon } from "./Icon";
import { MediaCollection } from "./MediaGrid";
import { Empty, ErrorNotice, GallerySkeleton } from "./ui";

interface Picture { media_id: number; taken: string; suspect: boolean }
interface TimelineEvent { id: number; name: string; start_at: string; end_at: string; item_count: number; with_person: number; reliable_dates: boolean }
interface TimelineData {
  person: { id: number; name: string; face_id: number | null };
  totals: { media: number; photos: number; videos: number; reliable: number; guessed: number; undated: number };
  first_seen: string | null; last_seen: string | null;
  first_picture: Picture | null; last_picture: Picture | null;
  guessed_span: { first: string; last: string } | null;
  years: TimelineYear[];
  gaps: { from: number; to: number }[];
  events: TimelineEvent[];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const longDate = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** When this person appears, year by year: reliable (camera) dates and guessed dates are always shown apart. */
export function PersonTimeline({ personId }: { personId: number }) {
  const data = useResource<TimelineData>(`/people/${personId}/timeline`);
  const viewer = useViewer();
  const [year, setYear] = useState<number | null>(null);
  const [month, setMonth] = useState<number | null>(null);
  const t = data.data;
  const bars = useMemo(() => (t ? yearBars(t.years) : []), [t]);
  // Start on the latest year with reliable pictures (else the latest year at all).
  useEffect(() => {
    if (!t || year !== null) return;
    const withReliable = [...t.years].reverse().find((y) => y.reliable > 0) ?? [...t.years].reverse().find((y) => y.photos + y.videos > 0);
    if (withReliable) setYear(withReliable.year);
  }, [t, year]);
  if (data.loading && !t) return <GallerySkeleton label="Building the timeline" />;
  if (data.error) return <ErrorNotice error={data.error} retry={data.reload} />;
  if (!t || !t.totals.media) return <Empty icon="calendar" title="No moments on this timeline" description="Indexed photos and videos of this person appear here." />;
  const selected = t.years.find((y) => y.year === year) ?? null;
  const range = selected && month ? monthRange(selected.year, month) : null;
  const monthStats = selected && month ? selected.months[month - 1] : null;
  const share = t.totals.media ? Math.round((t.totals.reliable / t.totals.media) * 100) : 0;
  const Seen = ({ label, day, picture }: { label: string; day: string | null; picture: Picture | null }) => (
    <div className="tl-fact">
      <span className="tl-fact-label">{label}</span>
      {day ? <strong>{longDate(day)}</strong> : <strong className="muted">No camera date</strong>}
      {picture && (
        <button type="button" className="link-button" onClick={() => viewer.openIds([picture.media_id], picture.media_id)}>
          See the picture
        </button>
      )}
      {picture?.suspect && <span className="tl-warn" title="A camera date before 2001, or exactly midnight on 1 January, usually means the camera's clock was never set.">
        camera clock may not have been set</span>}
    </div>
  );
  return (
    <section className="tl" aria-label={`Timeline of ${t.person.name}`}>
      <div className="tl-facts">
        <Seen label="First seen" day={t.first_seen} picture={t.first_picture} />
        <Seen label="Last seen" day={t.last_seen} picture={t.last_picture} />
        <div className="tl-fact">
          <span className="tl-fact-label">Pictures</span>
          <strong>{number(t.totals.photos)} photos · {number(t.totals.videos)} videos</strong>
        </div>
        <div className="tl-fact">
          <span className="tl-fact-label">Dates</span>
          <span className="tl-datebar" aria-hidden="true">
            <span className="is-reliable" style={{ flexGrow: t.totals.reliable }} />
            <span className="is-guessed" style={{ flexGrow: t.totals.guessed }} />
            <span className="is-undated" style={{ flexGrow: t.totals.undated }} />
          </span>
          <small>{number(t.totals.reliable)} from the camera ({share}%) · {number(t.totals.guessed)} guessed
            {t.totals.undated ? ` · ${number(t.totals.undated)} without a date` : ""}</small>
        </div>
      </div>
      {!t.first_seen && t.guessed_span && (
        <p className="tl-note">No picture of {t.person.name} has a camera date. Guessed dates run from {t.guessed_span.first.slice(0, 4)} to {t.guessed_span.last.slice(0, 4)}.</p>
      )}

      <div className="tl-legend">
        <span><i className="is-reliable" /> camera date (reliable)</span>
        <span><i className="is-guessed" /> guessed from the file name or file date</span>
        <span><i className="is-gap" /> no reliable picture that year</span>
      </div>
      <div className="tl-years" role="group" aria-label="Years">
        {bars.map((b) => {
          const y = b.year;
          return (
            <button key={y.year} type="button" aria-pressed={year === y.year}
              className={`tl-year${year === y.year ? " is-on" : ""}${y.gap ? " is-gap" : ""}${y.photos + y.videos === 0 ? " is-empty" : ""}`}
              onClick={() => { setYear(y.year); setMonth(null); }}
              title={`${y.year}: ${y.reliable} with a camera date, ${y.guessed} guessed${y.gap ? " · no reliable picture" : ""}`}>
              <span className={`tl-face${y.face && !y.face.reliable_date ? " is-guessed" : ""}`}>
                {y.face ? <img src={faceThumb(y.face.face_id)} alt="" loading="lazy" /> : null}
                {y.face?.confirmed_by_you && <span className="tl-yours" title="A face you confirmed"><Icon name="check" size={10} /></span>}
              </span>
              <span className="tl-bar">
                <span className="is-guessed" style={{ height: `${b.guessed}%` }} />
                <span className="is-reliable" style={{ height: `${b.reliable}%` }} />
              </span>
              <span className="tl-year-label">{y.year}</span>
              <span className="tl-year-count">{y.photos + y.videos || ""}</span>
            </button>
          );
        })}
      </div>
      {t.gaps.length > 0 && (
        <p className="tl-note">No reliable pictures of {t.person.name} in {t.gaps.map((g) => g.from === g.to ? `${g.from}` : `${g.from}–${g.to}`).join(", ")}.</p>
      )}

      {selected && (
        <div className="tl-months" role="group" aria-label={`Months of ${selected.year}`}>
          <div className="tl-months-head">
            <strong>{selected.year}</strong>
            <span className="muted">{number(selected.reliable)} with a camera date · {number(selected.guessed)} guessed</span>
          </div>
          {selected.months.length > 0 ? (
            <div className="tl-month-grid">
              {selected.months.map((m) => {
                const n = m.reliable + m.guessed;
                return (
                  <button key={m.month} type="button" disabled={!n} className={`tl-month${month === m.month ? " is-on" : ""}`}
                    onClick={() => setMonth(month === m.month ? null : m.month)} aria-pressed={month === m.month}>
                    <span className="tl-month-name">{MONTHS[m.month - 1]}</span>
                    <span className="tl-month-n">{n || "–"}</span>
                    {n > 0 && <span className="tl-month-split">{m.reliable ? <b className="is-reliable">{m.reliable}</b> : null}
                      {m.guessed ? <b className="is-guessed">{m.guessed}</b> : null}</span>}
                  </button>
                );
              })}
            </div>
          ) : <p className="tl-note">No pictures dated {selected.year}.</p>}
        </div>
      )}
      {range && monthStats && (
        <div className="tl-month-media">
          <p className="tl-note">{MONTHS[month! - 1]} {selected!.year}: {monthStats.reliable} with a camera date
            {monthStats.guessed ? `, ${monthStats.guessed} whose date is only a guess (may really be from another time)` : ""}.</p>
          <MediaCollection compact key={`${personId}:${range.from}`} filters={{ people: [personId], date_from: range.from, date_to: range.to }}
            tools={false} emptyTitle="Nothing here" emptyDescription="No pictures of this person in this month." />
        </div>
      )}

      {t.events.length > 0 && (
        <div className="tl-events">
          <h3>Events with {t.person.name} <span className="muted">({number(t.events.length)})</span></h3>
          <div className="tl-event-list">
            {t.events.slice(0, 60).map((e) => (
              <Link key={e.id} to={`/events/${e.id}`} className="tl-event">
                <strong>{e.name}</strong>
                <small>{longDate(e.start_at)}{e.end_at.slice(0, 10) !== e.start_at.slice(0, 10) ? ` – ${longDate(e.end_at)}` : ""}
                  {" · "}{number(e.with_person)} of {number(e.item_count)} pictures with {t.person.name}</small>
                {!e.reliable_dates && <span className="tl-warn">some dates are guesses</span>}
              </Link>
            ))}
          </div>
          {t.events.length > 60 && <p className="muted small-text">Showing the 60 most recent of {number(t.events.length)}.</p>}
        </div>
      )}
    </section>
  );
}
