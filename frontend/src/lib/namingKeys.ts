/** Keyboard shortcuts of the naming assistant, as a pure function (tested in namingKeys.test.ts).
 *
 * While you type a name only Enter (save) and Escape (leave the field) are taken; everything else is
 * text. Outside the field: S skip, M merge with the suggested person, ←/→ previous/next, N or / to
 * start typing a name. */
export type NamingAction = "save" | "blur" | "skip" | "merge" | "prev" | "next" | "focus" | null;

export function namingKey(key: string, opts: { typing: boolean; hasName: boolean; canMerge: boolean; modifier?: boolean }): NamingAction {
  if (opts.modifier) return null;                       // Ctrl/⌘ shortcuts (undo) belong to the app
  if (opts.typing) {
    if (key === "Enter") return opts.hasName ? "save" : null;
    if (key === "Escape") return "blur";
    return null;
  }
  switch (key) {
    case "s": case "S": return "skip";
    case "m": case "M": return opts.canMerge ? "merge" : null;
    case "ArrowLeft": return "prev";
    case "ArrowRight": return "next";
    case "n": case "N": case "/": case "Enter": return "focus";
    default: return null;
  }
}
