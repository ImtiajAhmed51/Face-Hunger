import type { MouseEventHandler } from "react";
import { Icon } from "../Icon";

export function TileCheck({ checked, label, onClick, tabIndex }: {
  checked: boolean; label: string; onClick: MouseEventHandler<HTMLButtonElement>; tabIndex?: number;
}) {
  return <button type="button" role="checkbox" aria-checked={checked} aria-label={label}
    className="tile-check" tabIndex={tabIndex} onClick={onClick}>
    <Icon name="check" size={14} />
  </button>;
}
