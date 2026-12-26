import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { Annotation, Compartment, EditorState, type Range } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  drawSelection,
  keymap,
  lineNumbers,
  placeholder,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';

export const EDITOR_FONTS: Record<string, string> = {
  mono: "'Menlo', 'Consolas', 'Monaco', monospace",
  sfmono: "'SF Mono', 'SFMono-Regular', ui-monospace, monospace",
  jetbrains: "'JetBrains Mono', 'Fira Code', Menlo, Consolas, monospace",
  firacode: "'Fira Code', Menlo, Consolas, monospace",
  cascadia: "'Cascadia Code', 'Cascadia Mono', Consolas, monospace",
  courier: "'Courier New', Courier, monospace",
  sans: "'Helvetica Neue', Helvetica, Arial, sans-serif",
  system: "system-ui, -apple-system, 'Segoe UI', sans-serif",
  arial: "Arial, sans-serif",
  verdana: "Verdana, Geneva, sans-serif",
  tahoma: "Tahoma, Geneva, sans-serif",
  trebuchet: "'Trebuchet MS', sans-serif",
  serif: "Georgia, 'Times New Roman', serif",
  times: "'Times New Roman', Times, serif",
  garamond: "Garamond, 'EB Garamond', Georgia, serif",
  palatino: "'Palatino Linotype', 'Book Antiqua', Palatino, serif",
};

type TagKind = 'size' | 'font';
type WrapKind = 'bold' | TagKind;

interface TokenMatch {
  kind: WrapKind;
  from: number;
  to: number;
  value?: string;
}

const BOLD_RE = /\*\*(?!\s)(?!\*)((?:(?!\*\*).)+?)(?<!\s)\*\*/g;
const SIZE_TOKEN_RE = /\[size=(\d{1,3})\]|\[\/size\]/g;
const FONT_TOKEN_RE = /\[font=([a-z0-9-]+)\]|\[\/font\]/g;
const OPEN_SIZE_END_RE = /\[size=(\d{1,3})\]$/;
const OPEN_FONT_END_RE = /\[font=([a-z0-9-]+)\]$/;
const OPEN_SIZE_START_RE = /^\[size=(\d{1,3})\]/;
const OPEN_FONT_START_RE = /^\[font=([a-z0-9-]+)\]/;
const CLOSE_SIZE_START_RE = /^\[\/size\]/;
const CLOSE_FONT_START_RE = /^\[\/font\]/;

const hideMark = Decoration.replace({});
const boldMark = Decoration.mark({ class: 'cm-live-bold' });
const sizeMarks = new Map<string, Decoration>();
const fontMarks = new Map<string, Decoration>();
const isProgrammatic = Annotation.define<boolean>();

function isValidSize(raw: string): boolean {
  if (!/^\d{1,3}$/.test(raw)) return false;
  const n = Number(raw);
  return n >= 8 && n <= 200;
}

function isValidFont(raw: string): boolean {
  return Object.prototype.hasOwnProperty.call(EDITOR_FONTS, raw);
}

function getSizeMark(px: string): Decoration {
  let mark = sizeMarks.get(px);
  if (!mark) {
    mark = Decoration.mark({
      class: 'cm-live-size',
      attributes: { style: `font-size: ${px}px` },
    });
    sizeMarks.set(px, mark);
  }
  return mark;
}

function getFontMark(key: string): Decoration {
  let mark = fontMarks.get(key);
  if (!mark) {
    mark = Decoration.mark({
      class: 'cm-live-font',
      attributes: { style: `font-family: ${EDITOR_FONTS[key]}` },
    });
    fontMarks.set(key, mark);
  }
  return mark;
}

function collectTagDecorations(
  lineFrom: number,
  text: string,
  re: RegExp,
  isValid: (val: string) => boolean,
  getMark: (val: string) => Decoration,
  decos: Range<Decoration>[],
  atomics: Range<Decoration>[],
): void {
  const stack: Array<{ value: string; openStart: number; openEnd: number }> = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = lineFrom + m.index;
    const end = start + m[0].length;
    if (m[1] !== undefined) {
      if (!isValid(m[1])) continue;
      stack.push({ value: m[1], openStart: start, openEnd: end });
    } else if (stack.length > 0) {
      const open = stack.pop()!;
      if (open.openEnd === start) continue;
      decos.push(hideMark.range(open.openStart, open.openEnd));
      decos.push(getMark(open.value).range(open.openEnd, start));
      decos.push(hideMark.range(start, end));
      atomics.push(hideMark.range(open.openStart, open.openEnd));
      atomics.push(hideMark.range(start, end));
    }
  }
}

function buildFormattingSets(view: EditorView): { decorations: DecorationSet; atomics: DecorationSet } {
  const decos: Range<Decoration>[] = [];
  const atomics: Range<Decoration>[] = [];
  let lastLine = -1;

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos);
      if (line.number === lastLine) {
        pos = line.to + 1;
        continue;
      }
      lastLine = line.number;

      BOLD_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = BOLD_RE.exec(line.text)) !== null) {
        const start = line.from + m.index;
        const innerStart = start + 2;
        const innerEnd = start + m[0].length - 2;
        const end = start + m[0].length;

        decos.push(hideMark.range(start, innerStart));
        decos.push(boldMark.range(innerStart, innerEnd));
        decos.push(hideMark.range(innerEnd, end));

        atomics.push(hideMark.range(start, innerStart));
        atomics.push(hideMark.range(innerEnd, end));
      }

      collectTagDecorations(
        line.from,
        line.text,
        SIZE_TOKEN_RE,
        isValidSize,
        getSizeMark,
        decos,
        atomics,
      );

      collectTagDecorations(
        line.from,
        line.text,
        FONT_TOKEN_RE,
        isValidFont,
        getFontMark,
        decos,
        atomics,
      );

      pos = line.to + 1;
    }
  }

  return {
    decorations: Decoration.set(decos, true),
    atomics: Decoration.set(atomics, true),
  };
}

const liveFormatPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    atomics: DecorationSet;

    constructor(view: EditorView) {
      const sets = buildFormattingSets(view);
      this.decorations = sets.decorations;
      this.atomics = sets.atomics;
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        const sets = buildFormattingSets(update.view);
        this.decorations = sets.decorations;
        this.atomics = sets.atomics;
      }
    }
  },
  {
    decorations: (v) => v.decorations,
    provide: (plugin) =>
      EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomics ?? Decoration.none),
  },
);

function scanOpenTokensBefore(text: string, absPos: number): TokenMatch[] {
  const tokens: TokenMatch[] = [];
  let cursor = absPos;
  let relEnd = text.length;

  while (relEnd > 0) {
    const slice = text.slice(0, relEnd);
    let matched: TokenMatch | null = null;

    if (slice.endsWith('**')) {
      matched = { kind: 'bold', from: cursor - 2, to: cursor };
    } else {
      const sizeMatch = OPEN_SIZE_END_RE.exec(slice);
      if (sizeMatch && isValidSize(sizeMatch[1]!)) {
        const len = sizeMatch[0].length;
        matched = { kind: 'size', from: cursor - len, to: cursor, value: sizeMatch[1] };
      } else {
        const fontMatch = OPEN_FONT_END_RE.exec(slice);
        if (fontMatch && isValidFont(fontMatch[1]!)) {
          const len = fontMatch[0].length;
          matched = { kind: 'font', from: cursor - len, to: cursor, value: fontMatch[1] };
        }
      }
    }

    if (!matched) break;
    tokens.push(matched);
    const len = matched.to - matched.from;
    cursor -= len;
    relEnd -= len;
  }

  return tokens;
}

function scanCloseTokensAfter(text: string, absPos: number): TokenMatch[] {
  const tokens: TokenMatch[] = [];
  let cursor = absPos;
  let relStart = 0;

  while (relStart < text.length) {
    const slice = text.slice(relStart);
    let matched: TokenMatch | null = null;

    if (slice.startsWith('**')) {
      matched = { kind: 'bold', from: cursor, to: cursor + 2 };
    } else {
      const sizeMatch = CLOSE_SIZE_START_RE.exec(slice);
      if (sizeMatch) {
        const len = sizeMatch[0].length;
        matched = { kind: 'size', from: cursor, to: cursor + len };
      } else {
        const fontMatch = CLOSE_FONT_START_RE.exec(slice);
        if (fontMatch) {
          const len = fontMatch[0].length;
          matched = { kind: 'font', from: cursor, to: cursor + len };
        }
      }
    }

    if (!matched) break;
    tokens.push(matched);
    const len = matched.to - matched.from;
    cursor += len;
    relStart += len;
  }

  return tokens;
}

function findAdjacentPair(
  doc: EditorState['doc'],
  from: number,
  to: number,
  kind: WrapKind,
): { open: TokenMatch; close: TokenMatch } | null {
  const line = doc.lineAt(from);
  if (doc.lineAt(to).number !== line.number) return null;

  const before = doc.sliceString(line.from, from);
  const after = doc.sliceString(to, line.to);
  const leftTokens = scanOpenTokensBefore(before, from);
  const rightTokens = scanCloseTokensAfter(after, to);

  const open = leftTokens.find((t) => t.kind === kind);
  const close = rightTokens.find((t) => t.kind === kind);
  return open && close ? { open, close } : null;
}

function isSingleWrappedTag(selected: string, kind: TagKind): { value: string; openLen: number; closeLen: number } | null {
  const openRe = kind === 'size' ? OPEN_SIZE_START_RE : OPEN_FONT_START_RE;
  const closeTag = `[/${kind}]`;
  const isValid = kind === 'size' ? isValidSize : isValidFont;
  const openMatch = openRe.exec(selected);
  if (!openMatch || !isValid(openMatch[1]!) || !selected.endsWith(closeTag)) return null;

  const tokenRe = kind === 'size' ? SIZE_TOKEN_RE : FONT_TOKEN_RE;
  tokenRe.lastIndex = 0;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(selected)) !== null) {
    if (m[1] !== undefined) {
      if (!isValid(m[1])) continue;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0) {
        if (m.index + m[0].length !== selected.length) return null;
        return { value: openMatch[1]!, openLen: openMatch[0].length, closeLen: closeTag.length };
      }
    }
  }
  return null;
}

function makeSelection(newFrom: number, newTo: number, backwards: boolean) {
  return backwards
    ? { anchor: newTo, head: newFrom }
    : { anchor: newFrom, head: newTo };
}

function applyInlineTag(kind: TagKind, value: string): boolean {
  if (!view || view.state.readOnly) return false;
  const isValid = kind === 'size' ? isValidSize : isValidFont;
  if (!isValid(value)) return false;

  const { from, to, anchor, head } = view.state.selection.main;
  if (from === to) return false;

  const backwards = anchor > head;
  const doc = view.state.doc;
  const selected = doc.sliceString(from, to);
  const openTag = `[${kind}=${value}]`;
  const closeTag = `[/${kind}]`;

  // Multi-line selection: wrap each non-empty line independently so line-scoped decorations render every line
  if (selected.includes('\n')) {
    const wrapped = selected
      .split('\n')
      .map((line) => (line.length > 0 ? `${openTag}${line}${closeTag}` : line))
      .join('\n');
    view.dispatch({
      changes: { from, to, insert: wrapped },
      selection: makeSelection(from, from + wrapped.length, backwards),
      userEvent: 'input',
    });
    view.focus();
    return true;
  }

  // Selected text itself is a single [tag=...]...[/tag] wrapper
  const selfWrap = isSingleWrappedTag(selected, kind);
  if (selfWrap) {
    if (selfWrap.value === value) {
      const inner = selected.slice(selfWrap.openLen, selected.length - selfWrap.closeLen);
      view.dispatch({
        changes: { from, to, insert: inner },
        selection: makeSelection(from, from + inner.length, backwards),
        userEvent: 'input',
      });
    } else {
      const delta = openTag.length - selfWrap.openLen;
      view.dispatch({
        changes: { from, to: from + selfWrap.openLen, insert: openTag },
        selection: makeSelection(from, to + delta, backwards),
        userEvent: 'input',
      });
    }
    view.focus();
    return true;
  }

  // Existing [tag=...]...[/tag] immediately surrounds selection (possibly outside other hidden tags)
  const pair = findAdjacentPair(doc, from, to, kind);
  if (pair) {
    if (pair.open.value === value) {
      const openLen = pair.open.to - pair.open.from;
      view.dispatch({
        changes: [
          { from: pair.open.from, to: pair.open.to, insert: '' },
          { from: pair.close.from, to: pair.close.to, insert: '' },
        ],
        selection: makeSelection(from - openLen, to - openLen, backwards),
        userEvent: 'input',
      });
    } else {
      const delta = openTag.length - (pair.open.to - pair.open.from);
      view.dispatch({
        changes: { from: pair.open.from, to: pair.open.to, insert: openTag },
        selection: makeSelection(from + delta, to + delta, backwards),
        userEvent: 'input',
      });
    }
    view.focus();
    return true;
  }

  // Wrap highlighted text in [tag=value]...[/tag] (markers are hidden by liveFormatPlugin)
  view.dispatch({
    changes: { from, to, insert: `${openTag}${selected}${closeTag}` },
    selection: makeSelection(from + openTag.length, to + openTag.length, backwards),
    userEvent: 'input',
  });
  view.focus();
  return true;
}

const lineNumbersComp = new Compartment();
const wrapComp = new Compartment();
const readOnlyComp = new Compartment();
const editableComp = new Compartment();
const placeholderComp = new Compartment();

let view: EditorView | null = null;
let onDocChange: () => void = () => {};

function getView(): EditorView {
  if (!view) throw new Error('CodeMirror editor not initialized');
  return view;
}

export function initCodeEditor(parent: HTMLElement, onChange: () => void): EditorView {
  if (view) return view;
  onDocChange = onChange;

  const state = EditorState.create({
    doc: '',
    extensions: [
      lineNumbersComp.of(lineNumbers()),
      wrapComp.of([]),
      readOnlyComp.of(EditorState.readOnly.of(false)),
      editableComp.of(EditorView.editable.of(true)),
      placeholderComp.of(placeholder('Start typing…')),
      drawSelection(),
      history(),
      liveFormatPlugin,
      EditorView.contentAttributes.of({
        spellcheck: 'false',
        autocapitalize: 'off',
        autocorrect: 'off',
      }),
      keymap.of([
        {
          key: 'Mod-b',
          run: () => {
            toggleEditorBold();
            return true;
          },
        },
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const programmatic = update.transactions.some((tr) => tr.annotation(isProgrammatic));
          if (!programmatic) onDocChange();
        }
      }),
    ],
  });

  view = new EditorView({ state, parent });
  return view;
}

export function getEditorValue(): string {
  return view ? view.state.doc.toString() : '';
}

export function hasEditorSelection(): boolean {
  if (!view || view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  return from !== to;
}

export function setEditorValue(text: string): void {
  const v = getView();
  v.dispatch({
    changes: { from: 0, to: v.state.doc.length, insert: text },
    annotations: isProgrammatic.of(true),
  });
}

export function setEditorReadOnly(readOnly: boolean): void {
  if (!view) return;
  view.dispatch({
    effects: [
      readOnlyComp.reconfigure(EditorState.readOnly.of(readOnly)),
      editableComp.reconfigure(EditorView.editable.of(!readOnly)),
    ],
  });
}

export function setEditorPlaceholder(text: string): void {
  if (!view) return;
  view.dispatch({
    effects: placeholderComp.reconfigure(text ? placeholder(text) : []),
  });
}

export function setEditorLineNumbers(on: boolean): void {
  if (!view) return;
  view.dispatch({
    effects: lineNumbersComp.reconfigure(on ? lineNumbers() : []),
  });
}

export function setEditorWrap(on: boolean): void {
  if (!view) return;
  view.dispatch({
    effects: wrapComp.reconfigure(on ? EditorView.lineWrapping : []),
  });
}

export function refreshEditorLayout(): void {
  view?.requestMeasure();
}

export function applyEditorFont(fontKey: string): boolean {
  return applyInlineTag('font', fontKey);
}

export function applyEditorSize(px: string): boolean {
  return applyInlineTag('size', px);
}

function splitWhitespace(text: string): { lead: string; core: string; trail: string } {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!m) return { lead: '', core: text, trail: '' };
  return { lead: m[1]!, core: m[2]!, trail: m[3]! };
}

function isSingleBold(text: string): boolean {
  return (
    text.length >= 4 &&
    text.startsWith('**') &&
    text.endsWith('**') &&
    !text.slice(2, -2).includes('**')
  );
}

export function toggleEditorBold(): boolean {
  if (!view || view.state.readOnly) return true;
  const { from, to, anchor, head } = view.state.selection.main;
  if (from === to) return false;

  const backwards = anchor > head;
  const doc = view.state.doc;
  const selected = doc.sliceString(from, to);

  // Multi-line selection: toggle each non-empty line independently so every line renders bold
  if (selected.includes('\n')) {
    const lines = selected.split('\n');
    const nonEmptyParts = lines
      .map((line) => splitWhitespace(line))
      .filter((p) => p.core.length > 0);
    if (nonEmptyParts.length === 0) return false;

    const allBold = nonEmptyParts.every((p) => isSingleBold(p.core));
    const next = lines
      .map((line) => {
        const { lead, core, trail } = splitWhitespace(line);
        if (!core) return line;
        if (allBold) {
          return `${lead}${core.slice(2, -2)}${trail}`;
        }
        const cleaned = core.replace(/\*\*/g, '');
        return cleaned ? `${lead}**${cleaned}**${trail}` : line;
      })
      .join('\n');

    view.dispatch({
      changes: { from, to, insert: next },
      selection: makeSelection(from, from + next.length, backwards),
      userEvent: 'input',
    });
    view.focus();
    return true;
  }

  // Trim leading/trailing whitespace outside **...** so markers always hide and render bold
  const { lead, core, trail } = splitWhitespace(selected);
  if (!core) return false;
  const innerFrom = from + lead.length;
  const innerTo = to - trail.length;

  // Selected core itself includes surrounding **...**
  if (isSingleBold(core)) {
    const inner = core.slice(2, -2);
    view.dispatch({
      changes: { from: innerFrom, to: innerTo, insert: inner },
      selection: makeSelection(innerFrom, innerFrom + inner.length, backwards),
      userEvent: 'input',
    });
    view.focus();
    return true;
  }

  // Hidden **...** immediately surround the core (possibly outside other hidden tags)
  const pair = findAdjacentPair(doc, innerFrom, innerTo, 'bold');
  if (pair && !core.includes('**')) {
    view.dispatch({
      changes: [
        { from: pair.open.from, to: pair.open.to, insert: '' },
        { from: pair.close.from, to: pair.close.to, insert: '' },
      ],
      selection: makeSelection(innerFrom - 2, innerTo - 2, backwards),
      userEvent: 'input',
    });
    view.focus();
    return true;
  }

  // Wrap core in **...**, stripping any inner ** that would break marker matching
  const cleaned = core.replace(/\*\*/g, '');
  if (!cleaned) return false;
  view.dispatch({
    changes: { from: innerFrom, to: innerTo, insert: `**${cleaned}**` },
    selection: makeSelection(innerFrom + 2, innerFrom + 2 + cleaned.length, backwards),
    userEvent: 'input',
  });
  view.focus();
  return true;
}
