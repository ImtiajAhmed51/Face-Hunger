/**
 * URL of a face crop. Face ids restart when the library is scanned into a fresh data folder,
 * and older builds told the browser to cache /api/faces/<id>/thumbnail as immutable for a day,
 * so a browser could keep showing another person's face under a reused id. Bumping
 * FACE_THUMB_VERSION moves every face crop to new URLs once; the server now sends
 * `Cache-Control: no-cache`, so the browser revalidates instead of trusting old copies.
 */
export const FACE_THUMB_VERSION = 2;

export function faceThumb(faceId: number | string): string {
  return `/api/faces/${faceId}/thumbnail?v=${FACE_THUMB_VERSION}`;
}
