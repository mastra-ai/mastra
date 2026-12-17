// @vitest-environment jsdom
import type { ModelPack, ModelSelectionRequest } from '@mastra/client-js';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { useReducer, useState } from 'react';
import { afterEach, expect, it } from 'vitest';

import { initialChatRuntime, runtimeReducer } from '../../services/runtime';
import { ChatRuntimeContext } from '../ChatRuntimeContext';
import { useChatModelFallback } from '../useChatModelFallback';

const primary = { entryId: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' };
const fallback = { entryId: 'openai/gpt-5', label: 'GPT-5' };
const fallbackMember = { modelId: fallback.entryId, thinkingLevel: 'low' } as const;
const build: ModelPack = {
  id: 'build',
  name: 'Build',
  models: [{ modelId: primary.entryId, thinkingLevel: 'low' }, fallbackMember],
};
const quick: ModelPack = {
  id: 'quick',
  name: 'Quick',
  models: [{ modelId: 'anthropic/claude-haiku-4-5', thinkingLevel: 'low' }],
};
const chooseBuild = { kind: 'pack', packId: build.id } as const;
const chooseQuick = { kind: 'pack', packId: quick.id } as const;

function RuntimeWithFallback({ children }: { children: ReactNode }) {
  const [runtime, dispatch] = useReducer(runtimeReducer, initialChatRuntime, state =>
    runtimeReducer(state, {
      type: 'event',
      event: {
        type: 'message_start',
        message: {
          id: 'm',
          role: 'assistant',
          createdAt: new Date(),
          content: {
            format: 2,
            parts: [
              {
                type: 'data-mastracode-model-fallback',
                data: { from: primary, to: fallback, reason: 'pool-exhausted', at: 1000 },
              },
            ],
          },
        },
      },
    }),
  );
  return (
    <ChatRuntimeContext.Provider
      value={{ ...runtime, clearModelFallback: () => dispatch({ type: 'clear-model-fallback' }) }}
    >
      {children}
    </ChatRuntimeContext.Provider>
  );
}

function renderPicker({
  initialPack = build,
  quickPack = quick,
  save = async () => {},
}: {
  initialPack?: ModelPack;
  quickPack?: ModelPack;
  save?: (selection: ModelSelectionRequest) => Promise<unknown>;
} = {}) {
  return renderHook(
    () => {
      const [savedPack, setSavedPack] = useState(initialPack);
      const [pendingPack, setPendingPack] = useState<ModelPack>();
      const selectedPack = pendingPack ?? savedPack;
      const activeModelId = selectedPack.models[0]?.modelId;
      const { fallbackModelId, select } = useChatModelFallback({
        activeModelId,
        selectedPack,
        pending: pendingPack !== undefined,
        select: async next => {
          const nextPack = next.kind === 'pack' && next.packId === quickPack.id ? quickPack : build;
          setPendingPack(nextPack);
          try {
            await save(next);
            setSavedPack(nextPack);
          } finally {
            setPendingPack(undefined);
          }
        },
      });
      return { selectedPack, fallbackModelId, displayedModelId: fallbackModelId ?? activeModelId, select };
    },
    { wrapper: RuntimeWithFallback },
  );
}

afterEach(cleanup);

it('shows the live fallback without changing the selected pack', () => {
  const { result } = renderPicker();
  expect(result.current.selectedPack).toBe(build);
  expect(result.current.displayedModelId).toBe(fallback.entryId);
});

it('ignores the fallback outside the selected pack', () => {
  const { result } = renderPicker({ initialPack: quick });
  expect(result.current.displayedModelId).toBe(quick.models[0]?.modelId);
});

it('does not label the active model as a fallback', () => {
  const { result } = renderPicker({ initialPack: { ...build, models: [fallbackMember] } });
  expect(result.current.fallbackModelId).toBeUndefined();
  expect(result.current.displayedModelId).toBe(fallback.entryId);
});

it('hides the fallback during a pending save even when both packs include it', async () => {
  const save = Promise.withResolvers<void>();
  const overlappingQuick = { ...quick, models: [...quick.models, fallbackMember] };
  const { result } = renderPicker({ save: () => save.promise, quickPack: overlappingQuick });
  expect(result.current.displayedModelId).toBe(fallback.entryId);

  let selection: Promise<void> | undefined;
  act(() => {
    selection = result.current.select?.(chooseQuick);
  });
  expect(result.current.selectedPack).toBe(overlappingQuick);
  expect(result.current.displayedModelId).toBe(quick.models[0]?.modelId);

  await act(async () => {
    save.resolve();
    await selection;
  });
});

it('shows the primary again after Build → Quick → Build on the same runtime', async () => {
  const { result } = renderPicker();
  expect(result.current.displayedModelId).toBe(fallback.entryId);
  await act(async () => result.current.select?.(chooseQuick));
  expect(result.current.selectedPack).toBe(quick);
  await act(async () => result.current.select?.(chooseBuild));
  expect(result.current.selectedPack).toBe(build);
  expect(result.current.displayedModelId).toBe(primary.entryId);
});

it('propagates a failed save and keeps the previous pack fallback', async () => {
  const error = new Error('Could not save selection');
  const { result } = renderPicker({ save: async () => Promise.reject(error) });
  await act(async () => {
    await expect(result.current.select?.(chooseQuick)).rejects.toBe(error);
  });
  expect(result.current.selectedPack).toBe(build);
  expect(result.current.displayedModelId).toBe(fallback.entryId);
});

it('saves without a runtime and keeps hosts without a save callback read-only', async () => {
  const selections: ModelSelectionRequest[] = [];
  const options = { selectedPack: build, activeModelId: primary.entryId, pending: false };
  const { result } = renderHook(() =>
    useChatModelFallback({ ...options, select: async next => selections.push(next) }),
  );
  expect(result.current.fallbackModelId).toBeUndefined();
  await result.current.select?.(chooseQuick);
  expect(selections).toEqual([chooseQuick]);

  const { result: readOnly } = renderHook(() => useChatModelFallback(options), { wrapper: RuntimeWithFallback });
  expect(readOnly.current.fallbackModelId).toBe(fallback.entryId);
  expect(readOnly.current.select).toBeUndefined();
});
