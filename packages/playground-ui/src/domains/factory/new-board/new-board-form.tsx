import { FactoryRequestError } from '@mastra/client-js';
import type { CreateBoardBody, InstalledBoardInfo } from '@mastra/client-js';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { keyFromName, keyProblem, starterBoard } from '../rules/board-draft';
import type { BoardDraft } from '../rules/board-draft';
import { Button } from '@/ds/components/Button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/ds/components/Field';
import { Input } from '@/ds/components/Input';
import { Notice } from '@/ds/components/Notice';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/ds/components/Select';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import type { LinkComponent } from '@/ds/types/link-component';
import { cn } from '@/lib/utils';

const STARTER = '__starter__';

/** What a new board starts with besides its name and key. */
export type NewBoardStart = Pick<BoardDraft, 'description' | 'phases'>;

export interface NewBoardFormProps {
  /** The boards a new one can copy, in the order they are offered. */
  boards: readonly InstalledBoardInfo[];
  /** Reads a board's description and phases when the new board starts from a copy of it. */
  readBoard: (boardId: string) => Promise<NewBoardStart>;
  /** Creates the board and answers its key; a `FactoryRequestError` rejection is shown on the form. */
  create: (body: CreateBoardBody) => Promise<string>;
  /** Runs once the board exists, with its key: hosts open its settings. */
  onCreated: (boardKey: string) => void;
  cancelHref: string;
  LinkComponent: LinkComponent;
  /** What the host adds under where the board starts, such as how cards reach it. */
  children?: ReactNode;
}

/**
 * Factory › New board: its name, key and the phases it starts with. Its phases are edited in its settings,
 * which open once it exists.
 */
export function NewBoardForm({
  boards,
  readBoard,
  create,
  onCreated,
  cancelHref,
  LinkComponent: Link,
  children,
}: NewBoardFormProps) {
  const [name, setName] = useState('');
  const [typedKey, setTypedKey] = useState<string>();
  const [source, setSource] = useState(STARTER);
  const [start, setStart] = useState<NewBoardStart>(starterBoard);
  const [copyError, setCopyError] = useState<string>();
  const [copying, setCopying] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<FactoryRequestError | Error>();
  const id = useId();
  // A create that answers after the form was left still lands in the cache, but must not move the person.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The key follows the name until it is typed by hand.
  const key = typedKey ?? keyFromName(name);
  const untouched = typedKey === undefined && name.trim() === '';
  // A create the server answers with a conflict is about the key, whatever holds it: shown on the key field.
  const refusedKey =
    createError instanceof FactoryRequestError && createError.status === 409 ? createError.message : undefined;
  const invalidKey = untouched
    ? undefined
    : keyProblem(
        key,
        boards.map(board => board.id),
      );
  const keyError = invalidKey ?? refusedKey;
  const pending = creating || copying;
  const sourceName = (value: string) => boards.find(board => board.id === value)?.title ?? 'Backlog, Doing, Done';

  const startFrom = async (value: string) => {
    const previous = source;
    setSource(value);
    setCopyError(undefined);
    setCreateError(undefined);
    if (value === STARTER) {
      setStart(starterBoard());
      return;
    }
    setCopying(true);
    try {
      setStart(await readBoard(value));
    } catch (error) {
      // The phases are still the previous source's, so the form says so.
      setSource(previous);
      setCopyError(error instanceof Error ? error.message : 'The board could not be read.');
    } finally {
      setCopying(false);
    }
  };

  const submit = async () => {
    setCreating(true);
    setCreateError(undefined);
    try {
      const boardKey = await create({ description: start.description, phases: start.phases, key, name: name.trim() });
      if (mounted.current) onCreated(boardKey);
    } catch (error) {
      if (mounted.current) setCreateError(error instanceof Error ? error : new Error('The board was not created.'));
    } finally {
      if (mounted.current) setCreating(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-6"
      aria-label="New board"
      onSubmit={event => {
        event.preventDefault();
        void submit();
      }}
    >
      <Field>
        <FieldLabel htmlFor={`${id}-name`}>Board name</FieldLabel>
        <Input
          id={`${id}-name`}
          value={name}
          disabled={pending}
          onChange={event => {
            setCreateError(undefined);
            setName(event.target.value);
          }}
        />
      </Field>
      <Field invalid={keyError !== undefined}>
        <FieldLabel htmlFor={`${id}-key`}>Board key</FieldLabel>
        <Input
          id={`${id}-key`}
          value={key}
          disabled={pending}
          onChange={event => {
            setCreateError(undefined);
            setTypedKey(event.target.value);
          }}
        />
        {keyError ? (
          <FieldError>{keyError}</FieldError>
        ) : (
          <FieldDescription>Names the board in links and the API. Cannot be changed later.</FieldDescription>
        )}
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-source`}>Start from</FieldLabel>
        <Select value={source} disabled={pending} onValueChange={value => void startFrom(String(value))}>
          <SelectTrigger id={`${id}-source`} size="sm" aria-label="Start from">
            {sourceName(source)}
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={STARTER}>{sourceName(STARTER)}</SelectItem>
            {boards.map(board => (
              <SelectItem key={board.id} value={board.id}>
                Copy of {board.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldDescription>The phases the board starts with. Change them once it's created.</FieldDescription>
      </Field>
      {copyError && (
        <Notice variant="destructive" role="alert" title="The board was not copied">
          {copyError}
        </Notice>
      )}
      {children}
      {createError && !refusedKey && (
        <Notice variant="destructive" role="alert" title="The board was not created">
          <span className="whitespace-pre-wrap">
            {createError instanceof FactoryRequestError && createError.conflicts.length > 0
              ? createError.conflicts.join('\n')
              : createError.message}
          </span>
        </Notice>
      )}
      <div className="flex justify-end gap-2">
        <Button render={<Link href={cancelHref} />} disabled={creating}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={pending || name.trim() === '' || invalidKey !== undefined}
          loading={creating}
        >
          Create board
        </Button>
      </div>
    </form>
  );
}

/** Shown instead of the form to someone the server would refuse a board to. */
export function NewBoardAdminOnlyNotice() {
  return <Notice variant="info">Only organization admins can create boards.</Notice>;
}

/** The New board form while the host checks who may create one: its fields and actions in place. */
export function NewBoardFormSkeleton() {
  return (
    <div role="status" aria-label="Loading new board form" className="flex flex-col gap-6">
      <div aria-hidden className="contents">
        <FieldSkeleton control="h-control-md w-full" />
        <FieldSkeleton control="h-control-md w-full" description="w-80" />
        <FieldSkeleton control="h-control-sm w-48" description="w-72" />
        <div className="flex justify-end gap-2">
          <Skeleton className="h-control-md w-18 rounded-full" />
          <Skeleton className="h-control-md w-28 rounded-full" />
        </div>
      </div>
    </div>
  );
}

function FieldSkeleton({ control, description }: { control: string; description?: string }) {
  return (
    <div className="grid gap-2">
      <SkeletonText line="text-label" className="h-3 w-24" />
      <Skeleton className={cn(control, 'rounded-full')} />
      {description && <SkeletonText line="-mt-1 text-caption" className={cn('h-3 max-w-full', description)} />}
    </div>
  );
}
