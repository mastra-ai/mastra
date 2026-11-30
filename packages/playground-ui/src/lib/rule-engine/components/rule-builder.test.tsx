// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { Rule, RuleGroup, RuleGroupDepth1 } from '../types';
import { RuleBuilder } from './rule-builder';
import type { JsonSchema } from './types';
import { TooltipProvider } from '@/ds/components/Tooltip';

// Base UI's Select synthesizes PointerEvents, which jsdom does not implement.
beforeAll(() => {
  if (window.PointerEvent === undefined) {
    Object.defineProperty(window, 'PointerEvent', { value: window.MouseEvent, configurable: true });
  }
});

afterEach(() => {
  cleanup();
});

const schema: JsonSchema = {
  type: 'object',
  properties: {
    plan: { type: 'string', title: 'Plan' },
    seats: { type: 'number', title: 'Seats' },
  },
};

function renderBuilder(initial: RuleGroup | undefined, maxDepth?: number, { copyOnChange = false } = {}) {
  const result = { current: initial };
  function Harness() {
    const [ruleGroup, setRuleGroup] = useState(initial);
    // react-hook-form, which every Studio call site uses, hands back a copy of the rule after each change.
    const store = (next: RuleGroup | undefined) => setRuleGroup(copyOnChange && next ? structuredClone(next) : next);
    return (
      <TooltipProvider>
        <RuleBuilder
          schema={schema}
          ruleGroup={ruleGroup}
          maxDepth={maxDepth}
          onChange={next => {
            result.current = next;
            store(next);
          }}
        />
      </TooltipProvider>
    );
  }
  render(<Harness />);
  return result;
}

async function choose(trigger: HTMLElement, option: RegExp) {
  fireEvent.click(trigger);
  const item = await screen.findByRole('option', { name: option });
  fireEvent.pointerDown(item, { pointerType: 'mouse' });
  fireEvent.click(item, { detail: 1 });
}

describe('RuleBuilder', () => {
  it('starts an empty rule set from its one action', () => {
    const result = renderBuilder(undefined);

    expect(screen.getByText('No conditions')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }));

    expect(result.current).toEqual({ operator: 'AND', conditions: [{ field: '', operator: 'equals', value: '' }] });
    expect(screen.getByRole('combobox', { name: 'Field' })).toBeTruthy();
  });

  it('keeps a typed number a number and switches every condition of the group to "or"', async () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [
        { field: 'seats', operator: 'greater_than', value: 5 },
        { field: 'plan', operator: 'equals', value: 'pro' },
      ],
    });

    const [seats] = screen.getAllByRole('textbox', { name: 'Value' });
    fireEvent.change(seats, { target: { value: '12.5' } });
    fireEvent.blur(seats);
    await choose(screen.getByRole('combobox', { name: 'Match all or any' }), /^or/);

    await waitFor(() => expect(result.current?.operator).toBe('OR'));
    expect(result.current).toEqual({
      operator: 'OR',
      conditions: [
        { field: 'seats', operator: 'greater_than', value: 12.5 },
        { field: 'plan', operator: 'equals', value: 'pro' },
      ],
    });
  });

  it('nests groups up to the depth limit and drops a group when its last rule is removed', () => {
    const result = renderBuilder(
      { operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: 'pro' }] },
      2,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add group' }));
    const nested = screen.getByRole('group', { name: 'Conditions joined with or' });
    expect(within(nested).queryByRole('button', { name: 'Add group' })).toBeNull();

    fireEvent.click(within(nested).getByRole('button', { name: 'Remove rule' }));

    expect(result.current).toEqual({
      operator: 'AND',
      conditions: [{ field: 'plan', operator: 'equals', value: 'pro' }],
    });
    expect(screen.queryByRole('group', { name: 'Conditions joined with or' })).toBeNull();
  });

  it('keeps keyboard focus on the rules as they are added and removed', () => {
    renderBuilder(undefined);

    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Field' }));

    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    expect(document.activeElement).toBe(screen.getAllByRole('combobox', { name: 'Field' })[1]);

    fireEvent.click(screen.getAllByRole('button', { name: 'Remove rule' })[1]);
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Field' }));

    fireEvent.click(screen.getByRole('button', { name: 'Remove rule' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add rule' }));
  });

  it('undoes a removed rule and a typed value one step each, then redoes them', () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [
        { field: 'plan', operator: 'equals', value: 'pro' },
        { field: 'seats', operator: 'greater_than', value: 5 },
      ],
    });
    const original = result.current;

    const [plan] = screen.getAllByRole('textbox', { name: 'Value' });
    for (const typed of ['t', 'te', 'tea', 'team']) fireEvent.change(plan, { target: { value: typed } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove rule' })[1]);
    expect(result.current).toEqual({
      operator: 'AND',
      conditions: [{ field: 'plan', operator: 'equals', value: 'team' }],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(result.current?.conditions).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(result.current).toEqual(original);
    const undo = screen.getByRole('button', { name: 'Undo' });
    expect(undo.getAttribute('aria-disabled')).toBe('true');
    // Out of steps, Undo keeps keyboard focus, and pressing it again changes nothing.
    undo.focus();
    fireEvent.click(undo);
    expect(document.activeElement).toBe(undo);
    expect(result.current).toEqual(original);

    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(result.current).toEqual({
      operator: 'AND',
      conditions: [{ field: 'plan', operator: 'equals', value: 'team' }],
    });
  });

  it('keeps the value field focused while typing when the owner copies the rule on every change', () => {
    const result = renderBuilder(
      { operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: '' }] },
      undefined,
      { copyOnChange: true },
    );
    const value = screen.getByRole('textbox', { name: 'Value' });
    value.focus();

    fireEvent.change(value, { target: { value: 't' } });
    fireEvent.change(value, { target: { value: 'team' } });

    expect(value.isConnected).toBe(true);
    expect(document.activeElement).toBe(value);
    expect(result.current?.conditions[0]).toEqual({ field: 'plan', operator: 'equals', value: 'team' });
  });

  it('moves a group with every grip menu action', async () => {
    const plan: Rule = { field: 'plan', operator: 'equals', value: 'pro' };
    const first: RuleGroupDepth1 = {
      operator: 'OR',
      conditions: [{ field: 'seats', operator: 'greater_than', value: 5 }],
    };
    const second: RuleGroupDepth1 = {
      operator: 'AND',
      conditions: [{ field: 'plan', operator: 'equals', value: 'team' }],
    };
    const result = renderBuilder({ operator: 'AND', conditions: [plan, first, second] }, undefined, {
      copyOnChange: true,
    });
    const runAction = async (grip: number, action: string) => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Group actions' })[grip]);
      fireEvent.click(await screen.findByRole('menuitem', { name: action }));
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    };

    await runAction(1, 'Move up');
    expect(result.current?.conditions).toEqual([plan, second, first]);

    await runAction(0, 'Move down');
    expect(result.current?.conditions).toEqual([plan, first, second]);

    await runAction(1, 'Move into group above');
    expect(result.current?.conditions).toEqual([plan, { ...first, conditions: [...first.conditions, second] }]);

    await runAction(1, 'Move out of group');
    expect(result.current?.conditions).toEqual([plan, first, second]);
  });

  it('leaves the rule alone when Cmd+Z is pressed inside an open picker', async () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [{ field: 'plan', operator: 'equals', value: 'pro' }],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    expect(result.current?.conditions).toHaveLength(2);

    fireEvent.click(screen.getAllByRole('combobox', { name: 'Operator' })[0]);
    const option = await screen.findByRole('option', { name: /^not equals$/ });
    fireEvent.keyDown(option, { key: 'z', metaKey: true });
    expect(result.current?.conditions).toHaveLength(2);

    fireEvent.keyDown(screen.getAllByRole('button', { name: 'Rule actions' })[0], { key: 'z', metaKey: true });
    expect(result.current?.conditions).toHaveLength(1);
  });
});
