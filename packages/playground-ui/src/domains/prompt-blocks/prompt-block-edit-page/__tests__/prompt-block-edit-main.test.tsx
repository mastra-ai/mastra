// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { PromptBlockEditMain } from '../prompt-block-edit-main';
import { usePromptBlockEditForm } from '../use-prompt-block-edit-form';
import type { PromptBlockFormValues } from '../utils/form-validation';
import { TooltipProvider } from '@/ds/components/Tooltip';

// Base UI's Dialog synthesizes PointerEvents, which jsdom does not implement.
beforeAll(() => {
  if (window.PointerEvent === undefined) {
    Object.defineProperty(window, 'PointerEvent', { value: window.MouseEvent, configurable: true });
  }
});

afterEach(() => {
  cleanup();
});

const block = (name: string, plan: string): PromptBlockFormValues => ({
  name,
  content: `Hello ${name}`,
  variables: { type: 'object', properties: { plan: { type: 'string', title: 'Plan' } } },
  rules: { operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: plan }] },
});

function Page({ source, values }: { source: string; values: PromptBlockFormValues }) {
  const { form } = usePromptBlockEditForm({ initialValues: values });
  return (
    <TooltipProvider>
      <PromptBlockEditMain form={form} sourceKey={source} />
    </TooltipProvider>
  );
}

describe('PromptBlockEditMain display conditions', () => {
  it('starts undo history afresh when another block opens', () => {
    const { rerender } = render(<Page key="form" source="a:latest" values={block('A', 'pro')} />);
    fireEvent.click(screen.getByRole('button', { name: /^\d+ rules$/ }));
    const [addRule] = screen.getAllByRole('button', { name: 'Add rule' }).slice(-1);
    fireEvent.click(addRule);
    expect(screen.getByRole('button', { name: 'Undo' }).getAttribute('aria-disabled')).toBeNull();

    // The edit page keeps this component mounted when the route moves to another block (browser back, say).
    rerender(<Page key="form" source="b:latest" values={block('B', 'team')} />);
    fireEvent.click(screen.getByRole('button', { name: /^\d+ rules$/ }));

    expect(screen.getByRole('button', { name: 'Undo' }).getAttribute('aria-disabled')).toBe('true');
  });
});
