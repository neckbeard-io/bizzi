/** How close to the bottom (px) counts as "at the latest" when scrolling back down. */
export const FOLLOW_THRESHOLD = 80;

export interface ScrollSample {
  /** scrollTop at the previous scroll event (or after the last programmatic scroll). */
  prevTop: number;
  top: number;
  scrollHeight: number;
  clientHeight: number;
  following: boolean;
}

/**
 * Whether the timeline should keep following new output after a scroll event.
 *
 * Any move up stops following, however small: a trackpad or smooth wheel scrolls a few pixels at a
 * time, and while a reply streams in each new chunk would otherwise pull the view straight back down,
 * so the top of the reply could never be read until it finished. A move up that still sits at the very
 * bottom (the scroller grew and the browser clamped scrollTop) doesn't count. Following resumes once the
 * reader scrolls back down to near the bottom.
 */
export function followAfterScroll(s: ScrollSample): boolean {
  const fromBottom = s.scrollHeight - s.top - s.clientHeight;
  const movedUp = s.top < s.prevTop - 0.5;
  if (movedUp) return fromBottom <= 1 ? s.following : false;
  return fromBottom < FOLLOW_THRESHOLD;
}
