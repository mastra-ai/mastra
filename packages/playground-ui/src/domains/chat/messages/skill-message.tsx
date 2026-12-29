import type { SkillActivation } from './skill-activation';
import { agentGlyph } from '@/ds/components/AgentIndicator';
import { SignalActivity, SignalLine } from '@/ds/components/ai/activity';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { ScrollArea } from '@/ds/components/ScrollArea';

const SkillGlyph = agentGlyph('skill');

export function SkillMessage({ activation, defaultOpen }: { activation: SkillActivation; defaultOpen?: boolean }) {
  const { name, arguments: args, instructions, description } = activation;
  const item = (
    <SignalLine
      label="Skill"
      detail={args ? `${name} ${args}` : name}
      icon={<SkillGlyph aria-hidden />}
      data-skill-name={name}
      aria-label={`Skill: ${name}`}
      defaultOpen={defaultOpen}
    >
      <ScrollArea maxHeight="24rem" revealScrollbarOnHover={false}>
        <MarkdownRenderer size="caption" hardWrapped>
          {instructions}
        </MarkdownRenderer>
      </ScrollArea>
    </SignalLine>
  );

  if (description === undefined) return item;

  return (
    <div className="flex flex-col">
      {item}
      <SignalActivity kind="reactive" label="Work item description" message={description} />
    </div>
  );
}
