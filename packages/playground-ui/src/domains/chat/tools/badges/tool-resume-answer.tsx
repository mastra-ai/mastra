import { useMemo, useState } from 'react';
import { WorkflowInputData } from '@/domains/workflows/workflow/workflow-input-data';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { Field, FieldError } from '@/ds/components/Field';
import { Txt } from '@/ds/components/Txt';
import { IconPlay } from '@/ds/icons/central/IconPlay';
import { Icon } from '@/ds/icons/Icon';
import { FormSubmitRow } from '@/lib/form/components/form-submit-row';
import { parseJsonDraft } from '@/lib/form/json-draft';
import { jsonSchemaToZodRuntime } from '@/lib/form/json-schema-to-zod-runtime';

export interface ToolResumeAnswerProps {
  /** The tool's resume schema as a JSON Schema object; without it the answer is written as JSON. */
  schema?: Record<string, unknown>;
  /** Sends the answer as the suspended call's resume data. */
  onResume: (resumeData: unknown) => Promise<void>;
  /** The chat is busy; the answer can't be sent yet. */
  disabled?: boolean;
}

const submitIcon = (
  <Icon>
    <IconPlay />
  </Icon>
);

/** The answer to a suspended tool call: a form from its resume schema, or JSON, sent as its resume data. */
export function ToolResumeAnswer({ schema, onResume, disabled }: ToolResumeAnswerProps) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const formSchema = useMemo(() => (schema ? jsonSchemaToZodRuntime(schema) : undefined), [schema]);
  const busy = sending || Boolean(disabled);

  const send = async (resumeData: unknown) => {
    setSending(true);
    setError(undefined);
    try {
      await onResume(resumeData);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "Couldn't send the answer.");
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      {formSchema ? (
        <div className="-mx-5">
          <WorkflowInputData
            schema={formSchema}
            isSubmitLoading={busy}
            submitButtonLabel="Resume"
            submitButtonIcon={submitIcon}
            collapsible={false}
            hideHeading
            hideInputTypeLabel
            onSubmit={send}
          />
        </div>
      ) : (
        <JsonAnswer sending={busy} onSubmit={send} />
      )}
      {error && (
        <Txt as="p" variant="caption" role="alert">
          {error}
        </Txt>
      )}
    </>
  );
}

function JsonAnswer({ sending, onSubmit }: { sending: boolean; onSubmit: (resumeData: unknown) => void }) {
  const [text, setText] = useState('{}');
  const [invalid, setInvalid] = useState<string>();
  return (
    <div className="flex flex-col gap-2">
      <Field invalid={invalid !== undefined}>
        <CodeEditor
          data-testid="tool-resume-json"
          value={text}
          onChange={value => {
            setText(value);
            setInvalid(undefined);
          }}
          editable={!sending}
        />
        <FieldError>{invalid}</FieldError>
      </Field>
      <FormSubmitRow
        isSubmitLoading={sending}
        submitButtonLabel="Resume"
        submitButtonIcon={submitIcon}
        onSubmit={() => {
          const draft = parseJsonDraft(text);
          if (draft.ok) onSubmit(draft.value);
          else setInvalid(draft.error);
        }}
      />
    </div>
  );
}
