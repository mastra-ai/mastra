import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';

import type { PlacedEdit } from '../live-edit/place-edit';
import { colorPass, editLines, fileLines, lineTokens } from './code-lines';
import type { CodeLine, ColorPass } from './code-lines';
import { CodeRows } from './code-rows';
import type { ColoredLine } from './code-rows';
import { contentLines } from './content-lines';
import { useHighlight } from '@/ds/components/Code';
import type { Highlighted } from '@/ds/components/Code';
import { MAX_HIGHLIGHT_LENGTH } from '@/ds/components/CodeEditor';
import type { HighlightLanguage } from '@/ds/components/CodeEditor';

const NO_LINES: readonly CodeLine[] = [];
const TAB_COLUMNS = 2;

const usePass = (highlighted: Highlighted | null) =>
  useMemo(() => (highlighted ? colorPass(highlighted) : undefined), [highlighted]);

function useColored(
  lines: readonly CodeLine[],
  first: ColorPass | undefined,
  second: ColorPass | undefined,
): ColoredLine[] {
  return useMemo(
    () => lines.map(line => ({ ...line, tokens: lineTokens(line, [first, second]) })),
    [lines, first, second],
  );
}

const columns = (line: string) => line.length + (line.split('\t').length - 1) * (TAB_COLUMNS - 1);

/** The code up to where the agent writes: it only grows, so each pass colors just what is new. */
function codeUpToEdit(lines: readonly string[], { start, typed }: PlacedEdit): string {
  return [...lines.slice(0, start), ...typed].join('\n');
}

export interface FileCodeProps {
  path: string;
  content: string;
  language?: HighlightLanguage;
  /** The lines the branch added, counting from 0. */
  added: ReadonlySet<number>;
  /** The edit the agent makes in this file. */
  edit?: PlacedEdit & { toolCallId: string };
  /** Keeps the line the agent writes in view. */
  following: boolean;
  /** What the code scrolls in. */
  viewportRef: RefObject<HTMLElement | null>;
}

/** Room kept around the agent's line: lines already written above it, the follow pill below it. */
const ROOM_ABOVE_PX = 40;
const ROOM_BELOW_PX = 80;

function scrollIntoSight(viewport: HTMLElement, end: HTMLElement, centered: boolean) {
  const top = end.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  const lowest = viewport.clientHeight - ROOM_BELOW_PX;
  if (centered) viewport.scrollTop += top - viewport.clientHeight / 2;
  else if (top > lowest) viewport.scrollTop += top - lowest;
  else if (top < ROOM_ABOVE_PX) viewport.scrollTop += top - ROOM_ABOVE_PX;
}

/** Keeps the end of an edit in sight as it is typed and as the pane changes size, once it has brought it up. */
function useEndInSight(viewportRef: RefObject<HTMLElement | null>, editId: string | undefined, typedLines: number) {
  const endRef = useRef<HTMLSpanElement>(null);
  const broughtUp = useRef<string>(undefined);

  useEffect(() => {
    const [viewport, end] = [viewportRef.current, endRef.current];
    if (editId === undefined || !viewport || !end) return;
    // The first call follows layout, so it brings the edit up; the panel then still grows around it.
    const observer = new ResizeObserver(() => {
      scrollIntoSight(viewport, end, broughtUp.current !== editId);
      broughtUp.current = editId;
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [viewportRef, editId]);

  useEffect(() => {
    const [viewport, end] = [viewportRef.current, endRef.current];
    if (editId !== undefined && broughtUp.current === editId && viewport && end) scrollIntoSight(viewport, end, false);
  }, [viewportRef, editId, typedLines]);

  return endRef;
}

/** A whole file with the lines the branch added tinted, and the agent's edit typed in place. */
export function FileCode({ path, content, language, added, edit, following, viewportRef }: FileCodeProps) {
  const lines = useMemo(() => contentLines(content), [content]);
  const longest = useMemo(() => lines.reduce((most, line) => Math.max(most, columns(line)), 0), [lines]);

  // Kept on after the first edit, so its lines hold their colors until the file is colored with them in it.
  const [colorsEdits, setColorsEdits] = useState(false);
  if (edit && !colorsEdits) setColorsEdits(true);
  const editable = colorsEdits && content.length <= MAX_HIGHLIGHT_LENGTH;
  const filePass = usePass(useHighlight(content, language));
  const editPass = usePass(
    useHighlight(edit && editable ? codeUpToEdit(lines, edit) : content, editable ? language : undefined),
  );

  const start = edit?.start ?? lines.length;
  const end = edit?.end ?? lines.length;
  const before = useMemo(() => fileLines(lines, 0, start, added), [lines, start, added]);
  const after = useMemo(() => fileLines(lines, end, lines.length, added), [lines, end, added]);
  const { removed, typed } = edit ? editLines(lines, edit) : { removed: NO_LINES, typed: NO_LINES };
  const coloredBefore = useColored(before, filePass, editPass);
  const coloredAfter = useColored(after, filePass, editPass);
  const color = (line: CodeLine, passes: readonly (ColorPass | undefined)[]) => ({
    ...line,
    tokens: lineTokens(line, passes),
  });

  // A small file is drawn whole, so the browser's own search finds everything in it.
  const nearViewportRef = content.length > MAX_HIGHLIGHT_LENGTH ? viewportRef : undefined;
  const endRef = useEndInSight(viewportRef, following ? edit?.toolCallId : undefined, typed.length);

  return (
    <pre aria-label={path} className="m-0 w-max min-w-full pb-16 text-body-sm [tab-size:2] text-foreground">
      <code className="block font-[inherit]" style={{ minWidth: `calc(${longest}ch + 6rem)` }}>
        <CodeRows lines={coloredBefore} viewportRef={nearViewportRef} />
        <CodeRows lines={removed.map(line => color(line, [filePass, editPass]))} viewportRef={nearViewportRef} />
        <CodeRows
          lines={typed.map(line => color(line, [editPass, filePass]))}
          typing={edit?.typing}
          endRef={edit ? endRef : undefined}
        />
        <CodeRows lines={coloredAfter} viewportRef={nearViewportRef} />
      </code>
    </pre>
  );
}
