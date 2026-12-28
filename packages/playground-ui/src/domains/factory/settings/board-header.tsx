import { BoardHeader as SharedBoardHeader } from '../canvas';
import type { StoredBoardInfo, BoardDraft } from '../index';
import type { BoardActionWrites } from './board-actions';

interface BoardHeaderProps {
  board: StoredBoardInfo;
  draft: BoardDraft;
  /** Whether the name and description stay as they are, including while a write holds the board still. */
  readOnly: boolean;
  /** Whether this user may change the board at all: reset it, delete it, edit it. */
  manageable: boolean;
  /** The write in flight holds the board still. */
  locked: boolean;
  writes: BoardActionWrites;
  /** The project's rules couldn't be read, so the canvas shows none. */
  rulesUnavailable: boolean;
  onChange: (patch: Pick<BoardDraft, 'name'> | Pick<BoardDraft, 'description'> | Pick<BoardDraft, 'icon'>) => void;
}

/** The board's header, its reset and delete sent with the revision the board was read at. */
export function BoardSettingsHeader({
  board,
  draft,
  readOnly,
  manageable,
  locked,
  writes,
  rulesUnavailable,
  onChange,
}: BoardHeaderProps) {
  const { reset, remove } = writes;
  return (
    <SharedBoardHeader
      name={draft.name}
      description={draft.description}
      icon={draft.icon}
      readOnly={readOnly}
      manageable={manageable}
      editable={board.editable}
      problems={board.problems}
      rulesFailed={rulesUnavailable}
      actions={{
        boardName: board.name,
        resettable: board.source !== 'stored',
        deletable: board.source !== 'builtin',
        busy: reset.running || remove.running,
        disabled: locked,
        onReset: () => reset.send(board.revision ?? 0),
        onDelete: () => remove.send(board.revision ?? 0),
      }}
      errors={{ resetError: reset.refusal?.reasons, deleteError: remove.refusal?.reasons }}
      onChange={onChange}
    />
  );
}
