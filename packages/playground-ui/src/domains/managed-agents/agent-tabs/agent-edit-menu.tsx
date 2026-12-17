import { Button } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconHammer } from '@/ds/icons/central/IconHammer';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconSettingsGear5 } from '@/ds/icons/central/IconSettingsGear5';
import { SkillIcon } from '@/ds/icons/SkillIcon';
import { useLinkComponent } from '@/lib/framework';

/** Channels either link to a page or open over the current one, such as a dialog on the chat. */
type AgentEditMenuChannels =
  | { channelsHref: string; onOpenChannels?: undefined }
  | { onOpenChannels: () => void; channelsHref?: undefined };

export type AgentEditMenuProps = {
  instructionsHref: string;
  toolsHref: string;
  skillsHref: string;
  settingsHref: string;
} & AgentEditMenuChannels;

export function AgentEditMenu({
  instructionsHref,
  toolsHref,
  skillsHref,
  channelsHref,
  onOpenChannels,
  settingsHref,
}: AgentEditMenuProps) {
  const { Link } = useLinkComponent();
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <Button variant="ghost" size="sm" icon={<IconPencil />} iconEnd={<IconChevronDownMedium />}>
            Edit
          </Button>
        }
      />
      <DropdownMenu.Content align="end" className="w-56">
        <DropdownMenu.Item render={<Link href={instructionsHref} />}>
          <IconFileText />
          Instructions
        </DropdownMenu.Item>
        <DropdownMenu.Item render={<Link href={toolsHref} />}>
          <IconHammer />
          Tools and connections
        </DropdownMenu.Item>
        <DropdownMenu.Item render={<Link href={skillsHref} />}>
          <SkillIcon />
          Skills
        </DropdownMenu.Item>
        {onOpenChannels ? (
          <DropdownMenu.Item onClick={onOpenChannels}>
            <IconHashtag />
            Channels and workspace
          </DropdownMenu.Item>
        ) : (
          <DropdownMenu.Item render={<Link href={channelsHref} />}>
            <IconHashtag />
            Channels and workspace
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Separator />
        <DropdownMenu.Item render={<Link href={settingsHref} />}>
          <IconSettingsGear5 />
          Agent settings
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
