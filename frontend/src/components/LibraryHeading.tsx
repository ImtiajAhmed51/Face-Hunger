import type { ReactNode } from "react";
import { Thumbnail } from "./ui";

export function LibraryHeading({ title, description, images = [], portraits = false, actions }: {
  title: string; description: string; images?: string[]; portraits?: boolean; actions?: ReactNode;
}) {
  return <header className="library-heading">
    <div><h1>{title}</h1><p>{description}</p>{actions}</div>
    {images.length > 0 && <div className={portraits ? "library-strip portraits" : "library-strip"} aria-hidden="true">
      {images.slice(0, 3).map(src => <Thumbnail key={src} src={src} alt="" />)}
    </div>}
  </header>;
}
