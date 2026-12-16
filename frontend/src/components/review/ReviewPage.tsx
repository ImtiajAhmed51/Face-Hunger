import type { ReactNode } from "react";
import { Thumbnail } from "../ui";
import { faceThumb } from "../../lib/faceThumb";

export function ReviewPage({ title, stats, subtitle, action, rail, className, children }: {
  title: string;
  stats?: ReactNode;
  subtitle?: ReactNode;
  action?: ReactNode;
  rail?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  if (!className?.includes("review-hub-page")) {
    return (
      <section className={`photos-page${className ? ` ${className}` : ""}`}>
        <header className="photos-heading"><h1>{title}</h1>{action}</header>
        {rail}
        <div className="photos-results"><div className="collection">{children}</div></div>
      </section>
    );
  }
  return (
    <section className={`photos-page photos-bento-page ${className}`}>
      <div className="photos-hero-card review-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>{title}</h1>
            {stats}
          </div>
          {action && <div className="photos-hero-actions">{action}</div>}
          {subtitle && <p className="review-hero-desc">{subtitle}</p>}
        </header>
        {rail}
      </div>
      <div className="photos-results photos-stage-card review-stage-card">
        <div className="collection review-stage-stack">{children}</div>
      </div>
    </section>
  );
}

export function FacePortrait({ id, alt = "" }: { id: number | null; alt?: string }) {
  return <Thumbnail src={id ? faceThumb(id) : null} alt={alt} icon="people" />;
}
