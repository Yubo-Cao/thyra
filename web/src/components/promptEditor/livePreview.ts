import {
  HighlightStyle,
  Language,
  LanguageDescription,
  ParseContext,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { markdownLanguage } from "@codemirror/lang-markdown";
import {
  type EditorState,
  type Extension,
  Facet,
  StateEffect,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { type MarkdownParser, parseCode } from "@lezer/markdown";
import { codeLanguages } from "./codeLanguages";
import { openImageViewer } from "./imageViewer";

/**
 * Typora-style live preview for the prompt editor: Markdown renders as it is
 * typed (bold, italic, code, headings, lists, links, images, fenced code with
 * highlighting), and only the element being edited shows its source.
 * Decorations never touch the document, so the draft stays the exact text
 * typed.
 */

/** Where the draft's images load from; null leaves their text showing. */
export type PromptImages = {
  /** A Markdown image's source, or an image path written out. */
  url(source: string): string | null;
  /** The image a draft's `[Image #N]` names (the whole text decides). */
  pasted(ref: number, doc: string): string | null;
  pending?(ref: number): boolean;
  /** Changes when a pending image acquires a path or is removed. */
  revision?: unknown;
};

/** Without a resolver, only web and inline images load. */
export const webImageUrl = (source: string) =>
  /^(?:https?:|data:image\/)/i.test(source) ? source : null;

const promptImages = Facet.define<PromptImages, PromptImages>({
  combine: (values) => values[0] ?? { url: webImageUrl, pasted: () => null },
});

// Claude Code's `[Image #2]` and Codex's `[image 2 ...]`, as pasted images
// show in their boxes; and an image file path on its own.
const IMAGE_TOKEN = /\[image #?(\d+)[^\]\n]*\]/gi;
const IMAGE_PATH =
  /(^|\s)((?:(?:\.{1,2})?\/|[\w-])[^\s<>()[\]]*\.(?:png|jpe?g|gif|webp|bmp|avif))(?=$|[\s,;:!?)]|\.(?:\s|$))/gi;
// Placeholders in code stay as written, and paths in links too (Markdown
// reads a placeholder's brackets as a link).
const CODE_NODES = new Set(["InlineCode", "FencedCode", "CodeBlock"]);
const LINK_NODES = new Set([
  ...CODE_NODES,
  "Link",
  "Image",
  "Autolink",
  "Table",
]);

// GitHub-flavoured Markdown as lang-markdown parses it, with fenced code
// handed to the languages above. Built on markdownLanguage itself (not
// `markdown()`, which bundles the HTML, CSS and JavaScript languages for
// inline HTML), so lang-markdown's commands still recognise it.
const promptMarkdown = new Language(
  markdownLanguage.data,
  (markdownLanguage.parser as MarkdownParser).configure(
    parseCode({
      codeParser: (info) => {
        const found = LanguageDescription.matchLanguageName(
          codeLanguages,
          info,
          true,
        );
        if (!found) return null;
        return (
          found.support?.language.parser ??
          ParseContext.getSkippingParser(found.load())
        );
      },
    }),
  ),
  [],
  "markdown",
);

// Colours come from the terminal theme (PromptEditor sets the variables).
const color = (name: string) => `var(--prompt-editor-${name})`;
const markdownStyle = HighlightStyle.define([
  // Larger headings keep the terminal's row height (a line-height of 1 fits
  // the bigger glyphs inside the row), so every line stays on the grid.
  { tag: tags.heading1, fontWeight: "700", fontSize: "1.2em", lineHeight: "1" },
  { tag: tags.heading2, fontWeight: "700", fontSize: "1.1em", lineHeight: "1" },
  {
    tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6],
    fontWeight: "700",
  },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.link, color: color("blue"), textDecoration: "underline" },
  { tag: tags.url, color: color("blue") },
  { tag: tags.monospace, color: color("magenta") },
  { tag: tags.quote, color: color("dim") },
  {
    tag: [tags.processingInstruction, tags.contentSeparator],
    color: color("dim"),
  },
  // Fenced code.
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.modifier],
    color: color("magenta"),
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp],
    color: color("green"),
  },
  {
    tag: [tags.number, tags.bool, tags.null, tags.atom],
    color: color("yellow"),
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: color("dim"),
    fontStyle: "italic",
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: color("blue"),
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace],
    color: color("cyan"),
  },
  { tag: [tags.propertyName, tags.attributeName], color: color("cyan") },
  { tag: [tags.inserted], color: color("green") },
  { tag: [tags.deleted, tags.invalid], color: color("red") },
]);

class MarkerWidget extends WidgetType {
  constructor(
    readonly kind: string,
    readonly text: string,
  ) {
    super();
  }
  eq(other: MarkerWidget) {
    return other.kind === this.kind && other.text === this.text;
  }
  toDOM(view: EditorView) {
    const marker = document.createElement("span");
    marker.className = "prompt-md-" + this.kind;
    marker.textContent = this.text;
    if (this.kind === "task") {
      const checked = this.text !== "☐";
      marker.setAttribute("role", "checkbox");
      marker.setAttribute("aria-checked", String(checked));
      marker.addEventListener("mousedown", (event) => event.preventDefault());
      marker.addEventListener("click", () => {
        if (view.state.readOnly || view.composing) return;
        const from = view.posAtDOM(marker) + 1;
        view.dispatch({
          changes: { from, to: from + 1, insert: checked ? " " : "x" },
          userEvent: "input",
        });
        view.focus();
      });
    }
    return marker;
  }
  ignoreEvent(event: Event) {
    return (
      this.kind === "task" &&
      (event.type === "mousedown" || event.type === "click")
    );
  }
}

const marker = (kind: string, text: string) =>
  Decoration.replace({ widget: new MarkerWidget(kind, text), atom: true });

// One widget per source row keeps the table on the grid even as it opens.
// A click places the cursor in the corresponding cell in the source.
class TableRowWidget extends WidgetType {
  constructor(
    readonly line: string,
    readonly columns: number,
    readonly heading: boolean,
  ) {
    super();
  }
  eq(other: TableRowWidget) {
    return (
      this.line === other.line &&
      this.columns === other.columns &&
      this.heading === other.heading
    );
  }
  toDOM(view: EditorView) {
    const row = document.createElement("span");
    row.className =
      "prompt-md-table" + (this.heading ? " prompt-md-table-heading" : "");
    row.style.gridTemplateColumns = `repeat(${this.columns},minmax(0,1fr))`;
    let offset = this.line.match(/^\s*\|/)?.[0].length ?? 0;
    for (const value of this.line
      .slice(offset)
      .replace(/\|\s*$/, "")
      .split(/(?<!\\)\|/)) {
      const cell = document.createElement("span");
      cell.textContent = value.trim().replace(/\\\|/g, "|");
      const at = offset + value.length - value.trimStart().length;
      cell.addEventListener("mousedown", (event) => {
        event.preventDefault();
        view.dispatch({ selection: { anchor: view.posAtDOM(row) + at } });
        view.focus();
      });
      row.append(cell);
      offset += value.length + 1;
    }
    return row;
  }
}
class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly pending = false,
    readonly below = false,
    readonly markdown = false,
  ) {
    super();
  }
  eq(other: ImageWidget) {
    return (
      other.src === this.src &&
      other.alt === this.alt &&
      other.pending === this.pending &&
      other.below === this.below &&
      other.markdown === this.markdown
    );
  }
  toDOM(view: EditorView) {
    const image = document.createElement("img");
    image.className = "prompt-md-image";
    if (this.pending) {
      image.classList.add("prompt-md-uploading");
      image.setAttribute("aria-busy", "true");
    }
    if (this.below) image.classList.add("prompt-md-below");
    image.alt = this.alt || this.src;
    image.title = this.alt;
    image.draggable = false;
    // A click opens it full size and leaves the caret where it was.
    image.addEventListener("mousedown", (event) => event.preventDefault());
    image.addEventListener("click", (event) => {
      if (this.markdown && event.altKey && !this.below) {
        view.dispatch({ selection: { anchor: view.posAtDOM(image) + 2 } });
        view.focus();
        return;
      }
      openImageViewer(
        this.src,
        this.alt,
        view.hasFocus ? () => view.focus() : undefined,
      );
    });
    // The line grows once the size is known.
    image.addEventListener("load", () => {
      if (!image.isConnected) return;
      view.requestMeasure();
      if (view.hasFocus && !view.compositionStarted)
        view.dispatch({
          effects: EditorView.scrollIntoView(view.state.selection.main.head, {
            yMargin: 0,
          }),
        });
    });
    image.addEventListener("error", () => {
      // Keep CodeMirror's widget root intact. Replacing it with a text
      // node makes the DOM observer treat the fallback as a draft edit.
      image.classList.add("prompt-md-faint");
      view.requestMeasure();
    });
    image.src = this.src;
    return image;
  }
  ignoreEvent(event: Event) {
    return event.type === "mousedown" || event.type === "click";
  }
}

const hide = Decoration.replace({ atom: true });
const codeLine = Decoration.line({ class: "prompt-md-code-line" });
const inlineCode = Decoration.mark({ class: "prompt-md-code" });
const faint = Decoration.mark({ class: "prompt-md-faint" });
const language = Decoration.mark({ class: "prompt-md-language" });
const inlineMarks = new Set([
  "EmphasisMark",
  "CodeMark",
  "StrikethroughMark",
  "LinkMark",
  "URL",
  "LinkTitle",
  "LinkLabel",
]);

/** Decorations for the visible ranges; exported for tests. */
export function livePreviewDecorations(
  state: EditorState,
  visible: readonly { from: number; to: number }[],
  focused: boolean,
): DecorationSet {
  // A caret immediately *after* the closing mark is already outside.
  const touches = (from: number, to: number, edges = false) =>
    focused &&
    state.selection.ranges.some((range) =>
      edges
        ? range.from <= to && range.to >= from
        : range.from < to && range.to > from,
    );
  const ranges: Range<Decoration>[] = [];
  const tree = syntaxTree(state);
  const { doc } = state;
  const images = state.facet(promptImages);
  for (const { from, to } of visible)
    tree.iterate({
      from,
      to,
      enter: (node) => {
        const { name, from: start, to: end } = node;
        const text = () => doc.sliceString(start, end);
        if (name === "FencedCode" || name === "CodeBlock") {
          for (let pos = doc.lineAt(start).from; pos <= end; ) {
            const line = doc.lineAt(pos);
            ranges.push(codeLine.range(line.from));
            pos = line.to + 1;
          }
          const editing = touches(start, end, true);
          for (
            let child = node.node.firstChild;
            child;
            child = child.nextSibling
          ) {
            if (child.name === "CodeMark" || child.name === "CodeInfo")
              ranges.push(
                (editing
                  ? faint
                  : child.name === "CodeInfo"
                    ? language
                    : hide
                ).range(child.from, child.to),
              );
          }
          return false;
        }
        if (name === "Table" && !touches(start, end, true)) {
          const columns =
            node.node.firstChild?.getChildren("TableDelimiter").length ?? 0;
          const header = doc.lineAt(start).text.trim();
          const count =
            columns +
            1 -
            Number(header.startsWith("|")) -
            Number(header.endsWith("|"));
          if (count < 1) return;
          for (
            let child = node.node.firstChild;
            child;
            child = child.nextSibling
          ) {
            const row =
              child.name === "TableDelimiter"
                ? marker("rule", "")
                : Decoration.replace({
                    widget: new TableRowWidget(
                      doc.sliceString(child.from, child.to),
                      count,
                      child.name === "TableHeader",
                    ),
                  });
            ranges.push(row.range(child.from, child.to));
          }
          return false;
        }
        if (name === "Link" && /^\[image #?\d+[^\]\n]*\]$/i.test(text()))
          return false;
        if (name === "Image") {
          const url = node.node.getChild("URL");
          const marks = node.node.getChildren("LinkMark");
          const source =
            url && doc.sliceString(url.from, url.to).replace(/^<|>$/g, "");
          const resolved = source && images.url(source);
          if (
            !resolved ||
            marks.length < 2 ||
            doc.lineAt(start).number !== doc.lineAt(end).number
          )
            return false;
          const alt = doc.sliceString(marks[0]!.to, marks[1]!.from);
          const editing =
            focused &&
            state.selection.ranges.some(
              (range) => range.head > start && range.head < end,
            );
          const widget = new ImageWidget(resolved, alt, false, editing, true);
          ranges.push(
            editing
              ? Decoration.widget({ widget, side: 1 }).range(end)
              : Decoration.replace({ widget, atom: true }).range(start, end),
          );
          return false;
        }
        if (name === "InlineCode") ranges.push(inlineCode.range(start, end));
        const parent = node.node.parent;
        if (name === "HeaderMark" && !touches(start, end, true)) {
          const space = doc.sliceString(end, end + 1) === " ";
          ranges.push(hide.range(start, space ? end + 1 : end));
        }
        if (name === "ListMark") {
          const ordered = /^\d/.test(text());
          ranges.push(
            marker(ordered ? "number" : "bullet", ordered ? text() : "•").range(
              start,
              end,
            ),
          );
        }
        if (name === "QuoteMark")
          ranges.push(marker("quote", "┃").range(start, end));
        if (name === "HorizontalRule")
          ranges.push(marker("rule", "").range(start, end));
        if (name === "TaskMarker")
          ranges.push(
            marker("task", /x/i.test(text()) ? "☑" : "☐").range(start, end),
          );
        if (
          inlineMarks.has(name) &&
          parent &&
          !touches(parent.from, parent.to)
        ) {
          if (name === "URL" && parent.name === "Autolink") return;
          if (
            start < end &&
            doc.lineAt(start).number === doc.lineAt(end).number
          )
            ranges.push(hide.range(start, end));
        }
      },
    });
  pastedImages(state, visible, tree, ranges);
  return Decoration.set(ranges, true);
}
/** `[Image #N]` placeholders and bare image paths, including on the active line. */
function pastedImages(
  state: EditorState,
  visible: readonly { from: number; to: number }[],
  tree: ReturnType<typeof syntaxTree>,
  ranges: Range<Decoration>[],
) {
  const images = state.facet(promptImages);
  const inside = (pos: number, names: Set<string>) => {
    for (
      let node = tree.resolveInner(pos, 1).node as typeof tree.topNode | null;
      node;
      node = node.parent
    )
      if (names.has(node.name)) return true;
    return false;
  };
  const add = (
    from: number,
    to: number,
    src: string | null,
    alt: string,
    literal: Set<string>,
    pending = false,
  ) => {
    if (src && !inside(from, literal))
      ranges.push(
        Decoration.replace({
          widget: new ImageWidget(src, alt, pending),
          atom: true,
        }).range(from, to),
      );
  };
  const doc = state.doc.toString();
  for (const { from, to } of visible)
    for (let pos = from; pos <= to; ) {
      const line = state.doc.lineAt(pos);
      pos = line.to + 1;

      for (const match of line.text.matchAll(IMAGE_TOKEN)) {
        const start = line.from + match.index;
        add(
          start,
          start + match[0].length,
          images.pasted(Number(match[1]), doc),
          match[0],
          CODE_NODES,
          images.pending?.(Number(match[1])),
        );
      }

      for (const match of line.text.matchAll(IMAGE_PATH)) {
        const start = line.from + match.index + match[1]!.length;
        const path = match[2]!;
        add(start, start + path.length, images.url(path), path, LINK_NODES);
      }
    }
}

export const refreshPreview = StateEffect.define<null>();
const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = livePreviewDecorations(
        view.state,
        view.visibleRanges,
        view.hasFocus,
      );
    }
    update(update: ViewUpdate) {
      if (update.view.compositionStarted) {
        this.decorations = this.decorations.map(update.changes);
        return;
      }
      if (
        update.transactions.some((tr) =>
          tr.effects.some((effect) => effect.is(refreshPreview)),
        ) ||
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        update.focusChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      )
        this.decorations = livePreviewDecorations(
          update.state,
          update.view.visibleRanges,
          update.view.hasFocus,
        );
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    // Keep motion, selection and deletion aligned with replaced units.
    provide: (plugin) =>
      EditorView.atomicRanges.of(
        (view) =>
          view.plugin(plugin)?.decorations.update({
            filter: (_from, _to, value) => value.spec.atom === true,
          }) ?? Decoration.none,
      ),
  },
);

/** The http(s) address of the link or autolink at `pos`, if any. */
export function linkAt(state: EditorState, pos: number): string | null {
  for (
    let node = syntaxTree(state).resolveInner(pos, 1).node as
      | ReturnType<typeof syntaxTree>["topNode"]
      | null;
    node;
    node = node.parent
  ) {
    if (node.name !== "Link" && node.name !== "Autolink" && node.name !== "URL")
      continue;
    const url = node.name === "URL" ? node : node.getChild("URL");
    const href = url && state.doc.sliceString(url.from, url.to);
    return href && /^https?:\/\//i.test(href) ? href : null;
  }
  return null;
}

// Ctrl/Cmd+click opens a link; a plain click places the caret to edit it.
const openLinks = EditorView.domEventHandlers({
  mousedown: (event, view) => {
    if (event.button !== 0 || !(event.ctrlKey || event.metaKey)) return false;
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    const href = pos === null ? null : linkAt(view.state, pos);
    if (!href) return false;
    event.preventDefault();
    window.open(href, "_blank", "noopener,noreferrer");
    return true;
  },
});

const livePreviewTheme = EditorView.baseTheme({
  // Six terminal rows tall at most; a click shows it full size.
  ".prompt-md-image": {
    display: "inline-block",
    maxWidth: "min(100%, 22ch)",
    height: "calc(6 * var(--prompt-editor-row, 1.3em))",
    objectFit: "contain",
    verticalAlign: "bottom",
    cursor: "zoom-in",
  },
  ".prompt-md-image.prompt-md-faint": { height: "auto" },
  ".prompt-md-image.prompt-md-below": {
    display: "block",
    height: "calc(5 * var(--prompt-editor-row, 1.3em))",
  },
  ".prompt-md-uploading": { opacity: "0.6", cursor: "progress" },
  ".prompt-md-language": { fontSize: "0.8em", color: color("dim") },
  ".prompt-md-task": { cursor: "pointer", color: color("cyan") },
  ".prompt-md-number, .prompt-md-quote": { color: color("blue") },
  ".prompt-md-rule": {
    display: "inline-block",
    width: "100%",
    height: "1px",
    verticalAlign: "middle",
    background: color("dim"),
  },
  ".prompt-md-table": {
    display: "inline-grid",
    width: "100%",
    verticalAlign: "top",
    cursor: "text",
  },
  ".prompt-md-table-heading": { fontWeight: "bold", color: color("cyan") },
  ".prompt-md-table span": {
    padding: "0 1ch",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ".prompt-md-code": {
    backgroundColor: `color-mix(in srgb, ${color("fg")} 10%, transparent)`,
  },
  ".prompt-md-code-line": {
    backgroundColor: `color-mix(in srgb, ${color("fg")} 6%, transparent)`,
  },
  ".prompt-md-faint, .prompt-md-bullet": { color: color("dim") },
});

/** Markdown with live preview: the language, highlighting and decorations. */
export function livePreview(images?: PromptImages): Extension {
  return [
    images ? promptImages.of(images) : [],
    openLinks,
    promptMarkdown,
    syntaxHighlighting(markdownStyle),
    livePreviewPlugin,
    livePreviewTheme,
  ];
}
