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
    phase: { type: 'string', enum: ['opened', 'closed', '123'] },
    merged: { type: 'boolean' },
    nullable: { type: 'string', enum: [null, 'null'] },
    seats: { type: 'number', title: 'Seats', enum: [10, 20] },
    labels: {
      type: 'array',
      title: 'Labels',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', title: 'Name' },
          score: { type: 'number', title: 'Score' },
          synonyms: { type: 'array', title: 'Synonyms', items: { type: 'string' } },
        },
      },
    },
    tags: { type: 'array', title: 'Tags', items: { type: 'string' } },
    aliases: { type: 'array', title: 'Aliases' },
    attachments: { type: 'array', title: 'Attachments', items: { type: 'object' } },
    matrix: { type: 'array', title: 'Matrix', items: { type: 'array', items: { type: 'string' } } },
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
  it('saves only a catalog value, preserving numeric-looking strings', async () => {
    const result = renderBuilder({ operator: 'AND', conditions: [{ field: 'phase', operator: 'equals', value: '' }] });
    await choose(screen.getByRole('combobox', { name: 'Value' }), /^123$/);
    expect(result.current?.conditions).toEqual([{ field: 'phase', operator: 'equals', value: '123' }]);
  });

  it.each(['in', 'not_in'] as const)('supports adding a typed boolean to %s', async operator => {
    const result = renderBuilder({ operator: 'AND', conditions: [{ field: 'merged', operator, value: [false] }] });
    await choose(screen.getByRole('combobox', { name: 'Values' }), /^true$/);
    expect(result.current?.conditions).toEqual([{ field: 'merged', operator, value: [false, true] }]);
  });

  it('keeps unavailable saved members when adding a catalog value', async () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [{ field: 'phase', operator: 'in', value: ['opened', 'reopened'] }],
    });
    const picker = screen.getByRole('combobox', { name: 'Values' });
    expect(picker.textContent).toContain('reopened (unavailable)');
    await choose(picker, /^closed$/);
    expect(result.current?.conditions).toEqual([
      { field: 'phase', operator: 'in', value: ['opened', 'reopened', 'closed'] },
    ]);
  });

  it('distinguishes null from a string with the same label', async () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [{ field: 'nullable', operator: 'equals', value: null }],
    });
    await choose(screen.getByRole('combobox', { name: 'Value' }), /^"null"$/);
    expect(result.current?.conditions).toEqual([{ field: 'nullable', operator: 'equals', value: 'null' }]);
  });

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
    // Undo holds focus through its last step, and once out of steps a press changes nothing.
    const undo = screen.getByRole('button', { name: 'Undo' });
    undo.focus();
    fireEvent.click(undo);
    expect(result.current).toEqual(original);
    expect(undo.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(undo);
    fireEvent.click(undo);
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
  it('tests the items of an array field: any item whose property matches', async () => {
    const result = renderBuilder({ operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: '' }] });

    await choose(screen.getByRole('combobox', { name: 'Field' }), /^Labels$/);
    // An array's items are reached through their own conditions, not a dotted path into the array.
    expect(screen.queryByRole('combobox', { name: 'Property' })).toBeNull();
    const items = screen.getByRole('group', { name: 'Item conditions' });
    await choose(within(items).getByRole('combobox', { name: 'Field' }), /^Name$/);
    fireEvent.change(within(items).getByRole('textbox', { name: 'Value' }), { target: { value: 'bug' } });

    expect(result.current).toEqual({
      operator: 'AND',
      conditions: [
        {
          field: 'labels',
          operator: 'some',
          value: { operator: 'AND', conditions: [{ field: 'name', operator: 'equals', value: 'bug' }] },
        },
      ],
    });
  });

  it('compares plain items themselves and keeps the item conditions when switching to every item', async () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [
        {
          field: 'tags',
          operator: 'some',
          value: { operator: 'AND', conditions: [{ field: '', operator: 'equals', value: 'urgent' }] },
        },
      ],
    });
    const items = screen.getByRole('group', { name: 'Item conditions' });
    expect(within(items).getByText('item')).toBeTruthy();
    expect(within(items).queryByRole('combobox', { name: 'Field' })).toBeNull();

    const [operator] = screen.getAllByRole('combobox', { name: 'Operator' });
    await choose(operator, /^every item where$/);
    fireEvent.click(within(items).getByRole('button', { name: 'Add item condition' }));

    expect(result.current?.conditions[0]).toEqual({
      field: 'tags',
      operator: 'every',
      value: {
        operator: 'AND',
        conditions: [
          { field: '', operator: 'equals', value: 'urgent' },
          { field: '', operator: 'equals', value: '' },
        ],
      },
    });

    const [field] = screen.getAllByRole('combobox', { name: 'Field' });
    await choose(field, /^Plan$/);
    expect(result.current?.conditions[0]).toEqual({ field: 'plan', operator: 'equals', value: undefined });
    expect(screen.queryByRole('group', { name: 'Item conditions' })).toBeNull();
  });

  it('undoes an added item condition apart from the value typed into it', () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [
        {
          field: 'tags',
          operator: 'some',
          value: { operator: 'AND', conditions: [{ field: '', operator: 'equals', value: '' }] },
        },
      ],
    });
    const items = screen.getByRole('group', { name: 'Item conditions' });
    fireEvent.change(within(items).getByRole('textbox', { name: 'Value' }), { target: { value: 'urgent' } });
    fireEvent.click(within(items).getByRole('button', { name: 'Add item condition' }));

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(result.current?.conditions[0]?.value).toEqual({
      operator: 'AND',
      conditions: [{ field: '', operator: 'equals', value: 'urgent' }],
    });
  });

  it('undoes typing into each item condition as its own step', () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [
        {
          field: 'tags',
          operator: 'some',
          value: {
            operator: 'OR',
            conditions: [
              { field: '', operator: 'equals', value: '' },
              { field: '', operator: 'equals', value: '' },
            ],
          },
        },
      ],
    });
    const values = () =>
      within(screen.getByRole('group', { name: 'Item conditions' })).getAllByRole('textbox', { name: 'Value' });
    fireEvent.change(values()[0], { target: { value: 'u' } });
    fireEvent.change(values()[0], { target: { value: 'urgent' } });
    fireEvent.change(values()[1], { target: { value: 'b' } });
    fireEvent.change(values()[1], { target: { value: 'bug' } });

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(result.current?.conditions[0]?.value).toEqual({
      operator: 'OR',
      conditions: [
        { field: '', operator: 'equals', value: 'urgent' },
        { field: '', operator: 'equals', value: '' },
      ],
    });
  });

  it('offers an array property of an item only the operators that look inside it', async () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [
        {
          field: 'labels',
          operator: 'some',
          value: { operator: 'AND', conditions: [{ field: 'score', operator: 'greater_than', value: 5 }] },
        },
      ],
    });
    const items = screen.getByRole('group', { name: 'Item conditions' });
    await choose(within(items).getByRole('combobox', { name: 'Field' }), /^Synonyms$/);

    expect(result.current?.conditions[0]?.value).toEqual({
      operator: 'AND',
      conditions: [{ field: 'synonyms', operator: 'contains', value: '' }],
    });
    fireEvent.click(within(items).getByRole('combobox', { name: 'Operator' }));
    const offered = (await screen.findAllByRole('option')).map(option => option.textContent);
    expect(offered).toEqual(['contains', 'not contains', 'exists', 'not exists']);
  });

  it('compares the items of an array without an item schema as strings', async () => {
    const result = renderBuilder({ operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: '' }] });

    await choose(screen.getByRole('combobox', { name: 'Field' }), /^Aliases$/);
    const items = screen.getByRole('group', { name: 'Item conditions' });
    await choose(within(items).getByRole('combobox', { name: 'Operator' }), /^contains$/);
    fireEvent.change(within(items).getByRole('textbox', { name: 'Value' }), { target: { value: 'acme' } });

    expect(result.current?.conditions[0]).toEqual({
      field: 'aliases',
      operator: 'some',
      value: { operator: 'AND', conditions: [{ field: '', operator: 'contains', value: 'acme' }] },
    });
  });

  it('compares object items with no declared properties as strings, instead of an empty field picker', async () => {
    const result = renderBuilder({ operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: '' }] });

    await choose(screen.getByRole('combobox', { name: 'Field' }), /^Attachments$/);
    const items = screen.getByRole('group', { name: 'Item conditions' });
    expect(within(items).getByText('item')).toBeTruthy();
    fireEvent.change(within(items).getByRole('textbox', { name: 'Value' }), { target: { value: 'a.pdf' } });

    expect(result.current?.conditions[0]).toEqual({
      field: 'attachments',
      operator: 'some',
      value: { operator: 'AND', conditions: [{ field: '', operator: 'equals', value: 'a.pdf' }] },
    });
  });

  it('starts each item condition on an array of arrays with an operator the item can take', async () => {
    const result = renderBuilder({ operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: '' }] });

    await choose(screen.getByRole('combobox', { name: 'Field' }), /^Matrix$/);
    const items = screen.getByRole('group', { name: 'Item conditions' });
    fireEvent.click(within(items).getByRole('button', { name: 'Add item condition' }));
    const values = within(items).getAllByRole('textbox', { name: 'Value' });
    expect(values).toHaveLength(2);
    fireEvent.change(values[0], { target: { value: 'x' } });

    expect(result.current?.conditions[0]?.value).toEqual({
      operator: 'AND',
      conditions: [
        { field: '', operator: 'contains', value: 'x' },
        { field: '', operator: 'contains', value: '' },
      ],
    });
  });

  it('checks whether an array field is there at all, with no value to fill in', async () => {
    const result = renderBuilder({
      operator: 'AND',
      conditions: [{ field: 'tags', operator: 'contains', value: 'vip' }],
    });

    await choose(screen.getByRole('combobox', { name: 'Operator' }), /^exists$/);

    expect(result.current?.conditions[0]).toEqual({ field: 'tags', operator: 'exists', value: undefined });
    expect(screen.queryByRole('textbox', { name: 'Value' })).toBeNull();
  });
});
