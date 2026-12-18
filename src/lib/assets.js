// Local asset URLs. Everything the page loads at runtime (still images, jar
// labels, hero clips, the story loop and the jar GLBs) lives under ./assets,
// resolved against the document base so the page works from any local path.

export function asset(path) {
  return new URL(`assets/${path}`, document.baseURI).href;
}
