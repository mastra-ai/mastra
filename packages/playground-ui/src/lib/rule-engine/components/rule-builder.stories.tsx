import type { Meta, StoryObj } from '@storybook/react-vite';
import * as React from 'react';

import type { RuleGroup } from '../types';

import { complexSchema } from './fixtures';
import { RuleBuilder } from './rule-builder';
import type { JsonSchema } from './types';
import { Card, CardContent, CardHeader, CardTitle } from '@/ds/components/Card';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { TooltipProvider } from '@/ds/components/Tooltip';

const meta: Meta<typeof RuleBuilder> = {
  title: 'Rule Engine/RuleBuilder',
  component: RuleBuilder,
  decorators: [
    Story => (
      <TooltipProvider>
        <Story />
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof RuleBuilder>;

// Simple flat schema
const simpleSchema: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', title: 'Name' },
    age: { type: 'number', title: 'Age' },
    country: { type: 'string', title: 'Country' },
    isActive: { type: 'boolean', title: 'Is Active' },
  },
};

// Nested schema with user object
const nestedSchema: JsonSchema = {
  type: 'object',
  properties: {
    user: {
      type: 'object',
      title: 'User',
      properties: {
        email: { type: 'string', title: 'Email' },
        profile: {
          type: 'object',
          title: 'Profile',
          properties: {
            firstName: { type: 'string', title: 'First Name' },
            lastName: { type: 'string', title: 'Last Name' },
            age: { type: 'number', title: 'Age' },
          },
        },
        settings: {
          type: 'object',
          title: 'Settings',
          properties: {
            newsletter: { type: 'boolean', title: 'Newsletter' },
            theme: { type: 'string', title: 'Theme' },
          },
        },
      },
    },
    subscription: {
      type: 'object',
      title: 'Subscription',
      properties: {
        plan: { type: 'string', title: 'Plan' },
        status: { type: 'string', title: 'Status' },
      },
    },
    country: { type: 'string', title: 'Country' },
  },
};

// Wrapper component to manage state
const RuleBuilderWithState = ({ schema, initialRuleGroup }: { schema: JsonSchema; initialRuleGroup?: RuleGroup }) => {
  const [ruleGroup, setRuleGroup] = React.useState<RuleGroup | undefined>(initialRuleGroup);

  return (
    <div className="w-150">
      <RuleBuilder schema={schema} ruleGroup={ruleGroup} onChange={setRuleGroup} />
      {ruleGroup && (
        <div className="mt-4 rounded-md bg-card p-3">
          <p className="mb-2 text-caption text-muted-foreground">Current rule group:</p>
          <pre className="overflow-auto text-caption text-foreground">{JSON.stringify(ruleGroup, null, 2)}</pre>
        </div>
      )}
    </div>
  );
};

export const Default: Story = {
  render: () => <RuleBuilderWithState schema={simpleSchema} />,
};

export const WithInitialRules: Story = {
  render: () => (
    <RuleBuilderWithState
      schema={simpleSchema}
      initialRuleGroup={{
        operator: 'AND',
        conditions: [
          { field: 'country', operator: 'equals', value: 'US' },
          { field: 'age', operator: 'greater_than', value: 18 },
        ],
      }}
    />
  ),
};

export const NestedFields: Story = {
  render: () => <RuleBuilderWithState schema={nestedSchema} />,
};

export const NestedFieldsWithRules: Story = {
  render: () => (
    <RuleBuilderWithState
      schema={nestedSchema}
      initialRuleGroup={{
        operator: 'AND',
        conditions: [
          { field: 'user.email', operator: 'contains', value: '@gmail' },
          { field: 'user.profile.age', operator: 'greater_than', value: 21 },
          { field: 'subscription.plan', operator: 'in', value: ['pro', 'enterprise'] },
        ],
      }}
    />
  ),
};

export const ComplexSchema: Story = {
  render: () => <RuleBuilderWithState schema={complexSchema} />,
};

export const AllOperators: Story = {
  render: () => (
    <RuleBuilderWithState
      schema={simpleSchema}
      initialRuleGroup={{
        operator: 'AND',
        conditions: [
          { field: 'name', operator: 'equals', value: 'John' },
          { field: 'name', operator: 'not_equals', value: 'Jane' },
          { field: 'name', operator: 'contains', value: 'oh' },
          { field: 'name', operator: 'not_contains', value: 'xx' },
          { field: 'age', operator: 'greater_than', value: 18 },
          { field: 'age', operator: 'less_than', value: 65 },
          { field: 'country', operator: 'in', value: ['US', 'CA', 'UK'] },
          { field: 'country', operator: 'not_in', value: ['RU', 'CN'] },
        ],
      }}
    />
  ),
};

export const EmptySchema: Story = {
  render: () => <RuleBuilderWithState schema={{ type: 'object', properties: {} }} />,
};

export const NestedGroups: Story = {
  render: () => (
    <RuleBuilderWithState
      schema={simpleSchema}
      initialRuleGroup={{
        operator: 'AND',
        conditions: [
          { field: 'country', operator: 'equals', value: 'US' },
          {
            operator: 'OR',
            conditions: [
              { field: 'age', operator: 'greater_than', value: 18 },
              { field: 'name', operator: 'contains', value: 'admin' },
            ],
          },
          { field: 'isActive', operator: 'equals', value: true },
        ],
      }}
    />
  ),
};

export const DeeplyNested: Story = {
  render: () => (
    <RuleBuilderWithState
      schema={simpleSchema}
      initialRuleGroup={{
        operator: 'AND',
        conditions: [
          { field: 'country', operator: 'equals', value: 'US' },
          {
            operator: 'OR',
            conditions: [
              { field: 'age', operator: 'greater_than', value: 18 },
              {
                operator: 'AND',
                conditions: [
                  { field: 'name', operator: 'contains', value: 'admin' },
                  { field: 'isActive', operator: 'equals', value: true },
                ],
              },
            ],
          },
        ],
      }}
    />
  ),
};

const nestedRules: RuleGroup = {
  operator: 'AND',
  conditions: [
    { field: 'country', operator: 'equals', value: 'US' },
    {
      operator: 'OR',
      conditions: [
        { field: 'age', operator: 'greater_than', value: 18 },
        { field: 'name', operator: 'contains', value: 'admin' },
      ],
    },
    { field: 'isActive', operator: 'equals', value: true },
  ],
};

/** The surface it ships on: the instruction block's display conditions dialog. */
export const InDialog: Story = {
  render: () => {
    const InDialogStory = () => {
      const [ruleGroup, setRuleGroup] = React.useState<RuleGroup | undefined>(nestedRules);
      return (
        <Dialog defaultOpen>
          <DialogContent size="xl">
            <DialogHeader>
              <DialogTitle>Display Conditions for Coding agent</DialogTitle>
              <DialogDescription>
                Configure when this entity should be displayed based on variable values.
              </DialogDescription>
            </DialogHeader>
            <DialogBody>
              <RuleBuilder schema={simpleSchema} ruleGroup={ruleGroup} onChange={setRuleGroup} />
            </DialogBody>
          </DialogContent>
        </Dialog>
      );
    };
    return <InDialogStory />;
  },
};

const longLabelSchema: JsonSchema = {
  type: 'object',
  properties: {
    customerAccountBillingRegionOverrideForEnterpriseContracts: {
      type: 'string',
      title: 'Customer account billing region override for enterprise contracts',
    },
    seats: { type: 'number', title: 'Seats' },
  },
};

export const LongLabels: Story = {
  render: () => (
    <RuleBuilderWithState
      schema={longLabelSchema}
      initialRuleGroup={{
        operator: 'OR',
        conditions: [
          {
            field: 'customerAccountBillingRegionOverrideForEnterpriseContracts',
            operator: 'not_in',
            value: ['eu-west-1-frankfurt-primary', 'ap-southeast-2-sydney-secondary', 'us-gov-west-1'],
          },
          { field: 'seats', operator: 'greater_than_or_equal', value: 1000000.125 },
        ],
      }}
    />
  ),
};

/** Inside a card on a page. A card marked `data-surface="card"` turns the builder into an inset, as a dialog does. */
export const InCard: Story = {
  render: () => {
    const InCardStory = ({ marked }: { marked: boolean }) => {
      const [ruleGroup, setRuleGroup] = React.useState<RuleGroup | undefined>(nestedRules);
      return (
        <Card data-surface={marked ? 'card' : undefined} className="w-150">
          <CardHeader>
            <CardTitle>{marked ? 'Card marked data-surface="card"' : 'Plain Card'}</CardTitle>
          </CardHeader>
          <CardContent>
            <RuleBuilder schema={simpleSchema} ruleGroup={ruleGroup} onChange={setRuleGroup} />
          </CardContent>
        </Card>
      );
    };
    return (
      <div className="flex flex-col gap-6">
        <InCardStory marked={false} />
        <InCardStory marked />
      </div>
    );
  },
};

// A pull request webhook: arrays of objects and of plain strings
const pullRequestSchema: JsonSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', title: 'Action' },
    pull_request: {
      type: 'object',
      title: 'Pull request',
      properties: {
        draft: { type: 'boolean', title: 'Draft' },
        labels: {
          type: 'array',
          title: 'Labels',
          items: { type: 'object', properties: { name: { type: 'string', title: 'Name' } } },
        },
        reviews: {
          type: 'array',
          title: 'Reviews',
          items: {
            type: 'object',
            properties: {
              state: { type: 'string', title: 'State' },
              author: { type: 'string', title: 'Author' },
            },
          },
        },
        changed_files: { type: 'array', title: 'Changed files', items: { type: 'string' } },
      },
    },
  },
};

export const ArrayItems: Story = {
  render: () => (
    <RuleBuilderWithState
      schema={pullRequestSchema}
      initialRuleGroup={{
        operator: 'AND',
        conditions: [
          { field: 'action', operator: 'equals', value: 'opened' },
          {
            field: 'pull_request.labels',
            operator: 'some',
            value: { operator: 'AND', conditions: [{ field: 'name', operator: 'equals', value: 'bug' }] },
          },
          {
            field: 'pull_request.reviews',
            operator: 'some',
            value: {
              operator: 'AND',
              conditions: [
                { field: 'state', operator: 'equals', value: 'approved' },
                { field: 'author', operator: 'equals', value: 'alice' },
              ],
            },
          },
          {
            field: 'pull_request.changed_files',
            operator: 'every',
            value: { operator: 'AND', conditions: [{ field: '', operator: 'not_contains', value: 'migrations/' }] },
          },
        ],
      }}
    />
  ),
};
