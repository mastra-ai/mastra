import { SettingsSubsection } from '../preferences/settings-subsection';
import type { BoardSettingsSkill } from '../settings/board-settings-host';
import { SkillBadges } from '../settings/skill-badges';

import { useFactorySettingsSlice } from './factory-settings-host';

import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import {
  SettingsContainer,
  SettingsEmptyRow,
  SettingsItem,
  SettingsListHeader,
  SettingsNoticeRow,
  SettingsSkeleton,
} from '@/ds/new/settings';
import { focusRing } from '@/ds/primitives/transitions';
import type { LinkComponent } from '@/ds/types/link-component';

/** A board phase that runs a skill, with the link to that phase. */
export interface SettingsSkillUse {
  key: string;
  board: string;
  phase: string;
  href: string;
}

export interface SettingsSkill {
  skill: BoardSettingsSkill;
  href: string;
  /** Undefined while the boards are unknown. */
  uses?: readonly SettingsSkillUse[];
}

export type SettingsSkills =
  | { status: 'pending' }
  | { status: 'error'; message: string }
  | { status: 'success'; skills: readonly SettingsSkill[] };

/** What the Skills section reads: the skills, where each one and its phases live, and whether new ones can be added. */
export interface FactorySettingsSkills {
  skills: SettingsSkills;
  /** Set when the host lets this user add skills. */
  newSkillHref?: string;
  /** Set when the boards failed to load, so phase uses are unknown. */
  boardsFailed?: boolean;
  LinkComponent: LinkComponent;
}

const linkStyle = `rounded-sm hover:underline ${focusRing}`;

function SkillUses({ uses, Link }: { uses: readonly SettingsSkillUse[]; Link: LinkComponent }) {
  if (uses.length === 0) {
    return (
      <Txt as="span" variant="meta" tone="muted">
        No phase runs it
      </Txt>
    );
  }
  return (
    <div data-slot="skill-uses" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <Txt as="span" variant="meta" tone="muted">
        Runs in
      </Txt>
      {uses.map(use => (
        <Txt key={use.key} as="span" variant="meta" wrap="anywhere" className="min-w-0">
          <Link href={use.href} className={`text-foreground ${linkStyle}`}>
            {use.board} › {use.phase}
          </Link>
        </Txt>
      ))}
    </div>
  );
}

function SkillItem({ item, Link }: { item: SettingsSkill; Link: LinkComponent }) {
  const { skill } = item;
  // The uses sit under the title rather than in `SettingsItem`'s right slot: that slot never shrinks, so a long list
  // of phases there ran off the card instead of wrapping.
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <SettingsItem
        title={
          <span className="flex min-w-0 items-center gap-2">
            <Link href={item.href} className={`truncate ${linkStyle}`}>
              {skill.name}
            </Link>
            {skill.error && <Badge variant="destructive">Failed to load</Badge>}
            <SkillBadges skill={skill} />
          </span>
        }
        description={
          skill.error ? (
            <span className="text-destructive-foreground">Agents cannot load this skill: {skill.error}</span>
          ) : (
            skill.description
          )
        }
      />
      {item.uses && <SkillUses uses={item.uses} Link={Link} />}
    </div>
  );
}

/**
 * Every skill in the factory, each with the board phases that run it. Agents load any of them when they need it; a
 * phase runs the one picked for it on its board's canvas.
 */
export function SkillsSection() {
  const { skills, newSkillHref, boardsFailed, LinkComponent: Link } = useFactorySettingsSlice('skills');
  const newSkill = newSkillHref ? (
    <Button size="sm" icon={<IconPlusMedium />} render={<Link href={newSkillHref} />}>
      New skill
    </Button>
  ) : undefined;

  return (
    <SettingsSubsection
      scope="factory"
      title="Available to agents"
      description="Agents load a skill when they need it. A phase runs the skill picked for it on its board."
    >
      {skills.status === 'pending' ? (
        <SettingsContainer>
          <SettingsSkeleton variant="item" label="Loading skills" />
        </SettingsContainer>
      ) : skills.status === 'error' ? (
        <Notice variant="destructive">
          <Notice.Message>{skills.message || 'Failed to load skills'}</Notice.Message>
        </Notice>
      ) : skills.skills.length === 0 ? (
        <SettingsContainer>
          <SettingsEmptyRow action={newSkill}>No skills</SettingsEmptyRow>
        </SettingsContainer>
      ) : (
        <SettingsContainer>
          <SettingsListHeader action={newSkill}>
            {skills.skills.length === 1 ? '1 skill' : `${skills.skills.length} skills`}
          </SettingsListHeader>
          <SettingsNoticeRow>
            {boardsFailed && (
              <Txt as="p" variant="caption" tone="muted">
                The boards could not be loaded, so which phases run each skill is not shown.
              </Txt>
            )}
          </SettingsNoticeRow>
          {skills.skills.map(item => (
            <SkillItem key={item.skill.name} item={item} Link={Link} />
          ))}
        </SettingsContainer>
      )}
    </SettingsSubsection>
  );
}
