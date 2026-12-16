import type { ReactNode } from "react";
import { Icon } from "./Icon";

export interface HeroStat {
  label: string;
  value: string;
  to?: string;
}

export function GalleryHero({
  title,
  description,
  eyebrow = "Private on-device library",
  stats,
  mosaicIds,
  children,
}: {
  title: string;
  description: string;
  eyebrow?: string;
  stats?: HeroStat[];
  mosaicIds?: number[];
  children: ReactNode;
}) {
  const hasMosaic = Boolean(mosaicIds && mosaicIds.length >= 4);
  return (
    <header className="gallery-hero">
      <div className="gallery-intro">
        <span className="gh-hero-eyebrow">
          <Icon name="shield" size={13} />
          {eyebrow}
        </span>
        <h1>{title}</h1>
        <p>{description}</p>
        {stats && stats.length > 0 && (
          <div className="gh-hero-stats" aria-label="Library summary">
            {stats.map((stat) => (
              <span key={stat.label} className="gh-stat-pill">
                <strong>{stat.value}</strong>
                <span>{stat.label}</span>
              </span>
            ))}
          </div>
        )}
        <div className="gallery-actions">{children}</div>
      </div>
      {hasMosaic ? (
        <div className="gallery-cover gh-hero-mosaic" aria-hidden="true">
          {mosaicIds!.slice(0, 4).map((id) => (
            <img key={id} src={`/api/media/${id}/thumbnail?size=480`} alt="" loading="eager" decoding="async" />
          ))}
        </div>
      ) : (
        <picture className="gallery-cover">
          <source media="(max-width: 680px)" srcSet="/artwork/salt-plain-small.webp" />
          <img src="/artwork/salt-plain.webp" alt="" fetchPriority="high" />
        </picture>
      )}
    </header>
  );
}
