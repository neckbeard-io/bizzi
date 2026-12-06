/** How close to the bottom (px) counts as "at the latest" when scrolling back down. */
export const FOLLOW_THRESHOLD = 80;

export interface ScrollSample {
  /** scrollTop at the previous scroll event (or after the last programmatic scroll). */
  prevTop: number;
  top: number;
  scrollHeight: number;
  clientHeight: number;
  following: boolean;
  /**
   * The reader just scrolled (wheel, touch, keys, scrollbar). Without it the move is the page's own:
   * rows above the view taking their real height, the browser clamping scrollTop as content shrinks.
   */
  user: boolean;
}

/**
 * Whether the timeline should keep following new output after a scroll event.
 *
 * Any move up by the reader stops following, however small: a trackpad or smooth wheel scrolls a few
 * pixels at a time, and while a reply streams in each new chunk would otherwise pull the view straight
 * back down, so the top of the reply could never be read until it finished. A move up the reader didn't
 * make never stops it: while a long history loads, rows above the view shrink to their measured height
 * and shift scrollTop up, and treating that as the reader leaving would strand them partway up the
 * history. Nor does a move up that still sits at the very bottom (the scroller grew and the browser
 * clamped scrollTop). Following resumes once the view comes back down to near the bottom.
 */
export function followAfterScroll(s: ScrollSample): boolean {
  const fromBottom = s.scrollHeight - s.top - s.clientHeight;
  const movedUp = s.top < s.prevTop - 0.5;
  if (movedUp) return s.user && fromBottom > 1 ? false : s.following;
  return s.following || fromBottom < FOLLOW_THRESHOLD;
}
