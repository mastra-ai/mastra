import { Input } from '@mastra/playground-ui/components/Input';
import { Textarea } from '@mastra/playground-ui/components/Textarea';
import { cn } from '@mastra/playground-ui/utils/cn';
import { useFormContext, useWatch } from 'react-hook-form';
import type { AgentBuilderEditFormValues } from '../../../schemas';

export interface AgentProfileDetailsProps {
  disabled?: boolean;
  className?: string;
  mode?: 'default' | 'highlighted';
}

const HIGHLIGHTED_CLASSNAME = 'px-16 justify-center items-center';

export const AgentProfileDetails = ({ disabled = false, className, mode = 'default' }: AgentProfileDetailsProps) => {
  const { setValue, control } = useFormContext<AgentBuilderEditFormValues>();
  const draftName = useWatch({ control, name: 'name' }) ?? '';
  const draftDescription = useWatch({ control, name: 'description' }) ?? '';

  const handleDraftNameChange = (value: string) => {
    if (disabled) return;
    setValue('name', value, { shouldDirty: true });
  };
  const handleDraftDescriptionChange = (value: string) => {
    if (disabled) return;
    setValue('description', value, { shouldDirty: true });
  };

  const isHighlighted = mode === 'highlighted';

  return (
    <div
      className={cn(
        'flex w-full max-w-[44ch] flex-col items-start gap-0.5',
        isHighlighted && HIGHLIGHTED_CLASSNAME,
        className,
      )}
    >
      <Input
        variant="inline"
        size="lg"
        textVariant="subheading"
        type="text"
        value={draftName}
        onChange={e => handleDraftNameChange(e.target.value)}
        placeholder="Untitled agent"
        aria-label="Agent name"
        disabled={disabled}
        data-testid="agent-configure-name"
        align={isHighlighted ? 'center' : undefined}
        className="w-full max-w-sm"
        style={{ viewTransitionName: 'agent-name' }}
      />
      <Textarea
        variant="inline"
        size="lg"
        autoGrow
        value={draftDescription}
        onChange={e => handleDraftDescriptionChange(e.target.value)}
        placeholder="What is this agent for?"
        aria-label="Description"
        disabled={disabled}
        data-testid="agent-configure-description"
        align={isHighlighted ? 'center' : undefined}
        rows={2}
        className="min-h-0 w-full"
        style={{ viewTransitionName: 'agent-description' }}
      />
    </div>
  );
};
