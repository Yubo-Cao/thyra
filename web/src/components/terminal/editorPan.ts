// The lazy editor registers only while visible on the active touch pane.
// Return the pixels left over for the existing one/two finger scroll.
export const editorPan = new WeakMap<HTMLElement, (dy: number) => number>();
