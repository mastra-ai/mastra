import { InlineText } from '../factory/canvas/inline-text';
import { MarkdownEditor } from '@/ds/components/MarkdownEditor';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { Txt } from '@/ds/components/Txt';

export interface SkillEditorFieldsProps {
  /** Omit when the name is shown elsewhere, e.g. as the page title of an existing skill. */
  name?: {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
    /** Shown under the name when it can't be saved as is. */
    problem?: string;
    autoFocus?: boolean;
  };
  description: string;
  onDescriptionChange: (value: string) => void;
  descriptionRequired?: boolean;
  instructions: string;
  onInstructionsChange: (value: string) => void;
  readOnly?: boolean;
  /** Notices drawn between the description and the instructions. */
  notices?: React.ReactNode;
  /** The skill's own file paths, such as `examples/table.md`: typing `@` in the instructions suggests them. */
  files?: readonly string[];
}

/** Inline name, description and markdown instructions of a skill. Hosts own loading and saving. */
export function SkillEditorFields({
  name,
  description,
  onDescriptionChange,
  descriptionRequired = false,
  instructions,
  onInstructionsChange,
  readOnly = false,
  notices,
  files,
}: SkillEditorFieldsProps) {
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-3">
        {name && (
          <>
            <Txt as="p" variant="body" tone="ink" className="min-w-0 break-words">
              <InlineText
                value={name.value}
                label="Name"
                placeholder={name.placeholder ?? 'skill-name'}
                readOnly={readOnly}
                autoFocus={name.autoFocus}
                variant="body"
                tone="ink"
                className="zoom-safe-text"
                onChange={name.onChange}
              />
            </Txt>
            {name.problem && (
              <Txt as="p" variant="caption" className="text-destructive-foreground">
                {name.problem}
              </Txt>
            )}
          </>
        )}
        {notices}
        <Txt as="p" variant="body" tone="muted">
          <InlineText
            value={description}
            label="Description"
            placeholder="Describe when agents should use it"
            multiline
            required={descriptionRequired}
            readOnly={readOnly}
            variant="body"
            tone="muted"
            className="w-full zoom-safe-text"
            onChange={onDescriptionChange}
          />
        </Txt>
      </div>
      <SkillInstructionsField value={instructions} readOnly={readOnly} files={files} onChange={onInstructionsChange} />
    </div>
  );
}

function SkillInstructionsField({
  value,
  readOnly,
  files,
  onChange,
}: {
  value: string;
  readOnly: boolean;
  files?: readonly string[];
  onChange: (value: string) => void;
}) {
  if (readOnly && value) return <MarkdownRenderer>{value}</MarkdownRenderer>;
  if (readOnly) {
    return (
      <Txt variant="body" tone="muted">
        No instructions
      </Txt>
    );
  }
  return (
    <MarkdownEditor
      aria-label="Instructions"
      value={value}
      placeholder="Write the instructions agents follow"
      files={files}
      onChange={onChange}
      variant="inline"
    />
  );
}
