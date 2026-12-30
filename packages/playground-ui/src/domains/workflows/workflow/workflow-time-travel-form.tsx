import { useContext, useMemo, useState } from 'react';
import { parse } from 'superjson';
import { z } from 'zod';
import { WorkflowRunContext } from '../context/workflow-run-context';
import { WorkflowInputData } from './workflow-input-data';
import { Card } from '@/ds/components/Card';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Field, FieldError, FieldLabel } from '@/ds/components/Field';
import { Notice } from '@/ds/components/Notice';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconEyeOpen } from '@/ds/icons/central/IconEyeOpen';
import { IconEyeSlash } from '@/ds/icons/central/IconEyeSlash';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { Icon } from '@/ds/icons/Icon';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { quietTextHover } from '@/ds/primitives/typography';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { jsonSchemaToZodRuntime } from '@/lib/form/json-schema-to-zod-runtime';
import { cn } from '@/utils/cn';
import { formatJSON, isValidJson } from '@/utils/formatting';

const buttonClass = quietTextHover;

export type WorkflowTimeTravelFormProps = {
  stepKey: string;
  closeModal: () => void;
  isPerStepRun?: boolean;
  isContinueRun?: boolean;
  buttonText?: string;
  inputData?: unknown;
  requestContext: Record<string, any>;
};

const prettyJson = (value: unknown) => {
  try {
    if (value === undefined || value === null) {
      return '{}';
    }
    return JSON.stringify(value, null, 2);
  } catch {
    return '{}';
  }
};

const JsonField = ({
  label,
  value,
  onChange,
  helperText,
  exampleCode,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  helperText?: string;
  exampleCode?: string;
}) => {
  const { handleCopy } = useCopyToClipboard({ text: value });
  const { handleCopy: handleCopyExample } = useCopyToClipboard({ text: exampleCode ?? '{}' });
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [isExampleOpen, setIsExampleOpen] = useState(false);

  const handleFormat = async () => {
    setFieldError(null);
    if (!value.trim()) {
      onChange('{}');
      return;
    }
    if (!isValidJson(value)) {
      setFieldError('Invalid JSON');
      return;
    }

    try {
      const formatted = await formatJSON(value);
      onChange(formatted);
    } catch {
      setFieldError('Unable to format JSON');
    }
  };

  return (
    <>
      {isExampleOpen && (
        <div className={cn(raisedSurfaceStyle, 'space-y-2 rounded-lg p-3')}>
          <div className="flex items-center gap-2">
            <Txt as="p" variant="caption" tone="muted">
              Example {label}
            </Txt>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={handleCopyExample}
                  className={buttonClass}
                  aria-label="Copy example JSON"
                >
                  <Icon>
                    <IconSquareBehindSquare1 />
                  </Icon>
                </button>
              </TooltipTrigger>
              <TooltipContent>Copy example JSON</TooltipContent>
            </Tooltip>
          </div>
          <CodeEditor
            value={exampleCode}
            language="json"
            editable={false}
            showCopyButton={false}
            aria-label={`Example ${label}`}
            className="h-[150px] w-full"
          />
        </div>
      )}
      <Field invalid={Boolean(fieldError)}>
        <Collapsible render={<Card />} open={isOpen} onOpenChange={setIsOpen}>
          <div className="flex w-full items-center justify-between px-3">
            <div>
              <FieldLabel size="bigger">{label}</FieldLabel>
              {helperText && (
                <Txt variant="meta" tone="muted">
                  {helperText}
                </Txt>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <button type="button" onClick={handleFormat} className={buttonClass} aria-label="Format JSON">
                    <Icon>
                      <IconCodeBrackets />
                    </Icon>
                  </button>
                </TooltipTrigger>
                <TooltipContent>Format JSON</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button type="button" onClick={handleCopy} className={buttonClass} aria-label="Copy JSON">
                    <Icon>
                      <IconSquareBehindSquare1 />
                    </Icon>
                  </button>
                </TooltipTrigger>
                <TooltipContent>Copy JSON</TooltipContent>
              </Tooltip>
              {exampleCode && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => setIsExampleOpen(!isExampleOpen)}
                      className={buttonClass}
                      aria-label={isExampleOpen ? `Hide example JSON` : `View example JSON`}
                    >
                      <Icon>{isExampleOpen ? <IconEyeSlash /> : <IconEyeOpen />}</Icon>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>View example JSON</TooltipContent>
                </Tooltip>
              )}
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className={buttonClass}
                  aria-label={isOpen ? `Collapse ${label}` : `Expand ${label}`}
                >
                  <Icon>
                    <DisclosureChevron direction="right" />
                  </Icon>
                </button>
              </CollapsibleTrigger>
            </div>
          </div>

          <CollapsibleContent>
            <div className="flex flex-col gap-2">
              <CodeEditor value={value} onChange={onChange} language="json" showCopyButton={false} className="h-65" />

              <FieldError>{fieldError}</FieldError>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </Field>
    </>
  );
};

export const WorkflowTimeTravelForm = ({
  stepKey,
  closeModal,
  isPerStepRun,
  isContinueRun,
  buttonText = 'Start time travel',
  inputData,
  requestContext,
}: WorkflowTimeTravelFormProps) => {
  const {
    result,
    workflow,
    timeTravelWorkflowStream,
    runId: prevRunId,
    workflowId,
    setDebugMode,
  } = useContext(WorkflowRunContext);

  const stepResult = inputData ? { payload: inputData } : result?.steps?.[stepKey];
  const [resumeData, setResumeData] = useState(() => '{}');
  const [contextValue, setContextValue] = useState(() => '{}');
  const [nestedContextValue, setNestedContextValue] = useState(() => '{}');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const stepDefinition = workflow?.allSteps?.[stepKey];

  const { schema: stepSchema } = useMemo(() => {
    if (!stepDefinition?.inputSchema) {
      return { schema: z.record(z.string(), z.any()) };
    }

    try {
      const parsed = parse(stepDefinition.inputSchema);
      const zodStateSchema = workflow?.stateSchema ? jsonSchemaToZodRuntime(parse(workflow.stateSchema)) : null;

      const zodStepSchema = jsonSchemaToZodRuntime(parsed as any);

      const schemaToUse = zodStateSchema
        ? z.object({
            inputData: zodStepSchema,
            initialState: zodStateSchema.optional(),
          })
        : zodStepSchema;
      return { schema: schemaToUse, schemaError: null };
    } catch (err) {
      console.error('Failed to parse step schema', err);
      return { schema: z.record(z.string(), z.any()) };
    }
  }, [stepDefinition?.inputSchema, workflow?.stateSchema]);

  const handleSubmit = async (data: Record<string, any>) => {
    setFormError(null);
    setIsSubmitting(true);

    try {
      const parsedResume = resumeData.trim() ? JSON.parse(resumeData) : {};
      const parsedContext = contextValue.trim() ? JSON.parse(contextValue) : {};
      const parsedNestedContext = nestedContextValue.trim() ? JSON.parse(nestedContextValue) : {};
      const { initialState, inputData: dataInputData } = data ?? {};
      const inputData = workflow?.stateSchema ? dataInputData : data;

      const payload = {
        runId: prevRunId,
        workflowId,
        step: stepKey,
        inputData,
        initialState,
        resumeData: Object.keys(parsedResume)?.length > 0 ? parsedResume : undefined,
        context: Object.keys(parsedContext)?.length > 0 ? parsedContext : undefined,
        nestedStepsContext: Object.keys(parsedNestedContext)?.length > 0 ? parsedNestedContext : undefined,
        requestContext: requestContext,
        ...(isContinueRun ? { perStep: false } : {}),
      };

      if (isContinueRun) {
        setDebugMode(false);
      }

      void timeTravelWorkflowStream(payload);

      closeModal();
    } catch (error) {
      console.error('Invalid JSON provided', error);
      setFormError(error instanceof Error ? error.message : 'Error time traveling workflow');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <TooltipProvider>
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <Txt as="p" variant="heading" tone="muted">
            Input data
          </Txt>
          <Txt variant="meta" tone="muted">
            Step: {stepKey}
          </Txt>
        </div>

        <WorkflowInputData
          schema={stepSchema}
          defaultValues={stepResult?.payload}
          isSubmitLoading={isSubmitting}
          submitButtonLabel={buttonText}
          onSubmit={handleSubmit}
        >
          <div className="space-y-4 pb-4">
            {isPerStepRun || isContinueRun ? null : (
              <>
                <JsonField
                  label="Resume Data (JSON)"
                  value={resumeData}
                  onChange={setResumeData}
                  helperText="Provide any resume payloads that should be passed to the step."
                />
                <JsonField
                  label="Context (JSON)"
                  value={contextValue}
                  onChange={setContextValue}
                  helperText="Only include top level steps (no nested workflow steps) that are required in the time travel execution."
                  exampleCode={prettyJson({
                    stepId: {
                      status: 'success',
                      payload: {
                        value: 'test value',
                      },
                      output: {
                        value: 'test output',
                      },
                    },
                  })}
                />
                <JsonField
                  label="Nested Step Context (JSON)"
                  value={nestedContextValue}
                  onChange={setNestedContextValue}
                  helperText="Includes nested workflow steps that are required in the time travel execution."
                  exampleCode={prettyJson({
                    nestedWorkflowId: {
                      stepId: {
                        status: 'success',
                        payload: {
                          value: 'test value',
                        },
                        output: {
                          value: 'test output',
                        },
                      },
                    },
                  })}
                />
              </>
            )}
            {formError && (
              <div role="alert">
                <Notice variant="destructive">{formError}</Notice>
              </div>
            )}
          </div>
        </WorkflowInputData>
      </div>
    </TooltipProvider>
  );
};
