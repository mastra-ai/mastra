import type { Meta, StoryObj } from '@storybook/react-vite';
import { Avatar } from '../Avatar';
import { Button } from '../Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../Card';
import { Txt } from '../Txt';
import { Item, ItemGroup, ItemIcon } from './item';
import { IconRobot } from '@/ds/icons/central/IconRobot';

const meta: Meta<typeof Item> = {
  title: 'Design System/Elements/Item',
  component: Item,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Item>;

export const Default: Story = {
  render: () => (
    <div className="w-80">
      <Item
        media={
          <ItemIcon>
            <IconRobot />
          </ItemIcon>
        }
        title="support-agent"
        description="Answered ticket #4821"
      >
        <Txt as="span" variant="caption" tone="muted">
          Just now
        </Txt>
      </Item>
    </div>
  ),
};

const members = [
  { name: 'Ada Park', email: 'ada@acme.dev', initials: 'AP' },
  { name: 'Sam Ortiz', email: 'sam@acme.dev', initials: 'SO' },
  { name: 'Lee Chen', email: 'lee@acme.dev', initials: 'LC' },
];

/** A list of items in a card: `ItemGroup` keeps them 12px apart. */
export const InACard: Story = {
  render: () => (
    <Card className="w-96">
      <CardHeader>
        <CardTitle>Team</CardTitle>
        <CardDescription>Invite people to this project.</CardDescription>
      </CardHeader>
      <CardContent>
        <ItemGroup>
          {members.map(member => (
            <Item
              key={member.email}
              media={
                <Avatar size="md">
                  <Avatar.Fallback>{member.initials}</Avatar.Fallback>
                </Avatar>
              }
              title={member.name}
              description={member.email}
            >
              <Button size="sm" variant="ghost">
                Remove
              </Button>
            </Item>
          ))}
        </ItemGroup>
      </CardContent>
    </Card>
  ),
};
