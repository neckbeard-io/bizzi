/**
 * Sizes a textarea to its content, up to `max` pixels. Measuring needs the box collapsed for a moment, so
 * the parent's height is held meanwhile and the layout around it never shrinks. Otherwise a scroll
 * container beside it (the timeline above the message box) grows for that instant, the browser clamps its
 * scroll position, and the view jumps while you type.
 */
export function fitTextarea(el: HTMLTextAreaElement, max: number): void {
  const parent = el.parentElement;
  const held = parent?.style.minHeight ?? '';
  if (parent) parent.style.minHeight = `${parent.offsetHeight}px`;
  const scroll = el.scrollTop;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  el.scrollTop = scroll;
  if (parent) parent.style.minHeight = held;
}
