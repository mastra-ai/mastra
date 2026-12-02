import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@mastra/playground-ui/components/Dialog';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Textarea } from '@mastra/playground-ui/components/Textarea';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useState } from 'react';
import type { TagAnalysisRequest } from '../utils/tag-analysis';
import { LLMModels, LLMProviders } from '@/domains/llm';

interface ModelChoice {
  provider: string;
  model: string;
}

interface AnalyzeFormProps {
  itemCount: number;
  choice: ModelChoice;
  onChoiceChange: (choice: ModelChoice) => void;
  onAnalyze: (request: TagAnalysisRequest) => void;
}

/** Mounts with the dialog content, so the instructions start blank on every opening. */
function AnalyzeForm({ itemCount, choice, onChoiceChange, onAnalyze }: AnalyzeFormProps) {
  const [prompt, setPrompt] = useState('');
  const { provider, model } = choice;

  return (
    <>
      <DialogHeader>
        <DialogTitle>Analyze Items</DialogTitle>
        <DialogDescription>Use an LLM to automatically suggest tags for the selected items.</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <div className="grid grid-cols-2 gap-2">
          <Field className="gap-1">
            <FieldLabel>Provider</FieldLabel>
            <LLMProviders
              aria-label="Provider"
              value={provider}
              onValueChange={next => onChoiceChange({ provider: next, model })}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel>Model</FieldLabel>
            <LLMModels
              aria-label="Model"
              llmId={provider}
              value={model}
              onValueChange={next => onChoiceChange({ provider, model: next })}
            />
          </Field>
        </div>
        <Txt variant="meta" tone="muted">
          {itemCount} item{itemCount !== 1 ? 's' : ''} will be analyzed
        </Txt>
        <Field className="gap-1">
          <FieldLabel>Instructions (optional)</FieldLabel>
          <Textarea
            className="text-caption"
            value={prompt}
            onChange={event => setPrompt(event.target.value)}
            placeholder="E.g., Focus on safety issues and factual errors"
            rows={3}
          />
        </Field>
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction
          onConfirm={() => onAnalyze({ modelId: `${provider}/${model}`, prompt })}
          disabled={!provider || !model}
        >
          Analyze
        </DialogAction>
      </DialogFooter>
    </>
  );
}

export interface ReviewAnalyzeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** How many items the analysis covers. */
  itemCount: number;
  /** Starts the analysis with the picked model and instructions. */
  onAnalyze: (request: TagAnalysisRequest) => void;
}

/** Picks the model, and optional instructions, that propose tags for the selected items. The model stays picked. */
export function ReviewAnalyzeDialog({ open, onOpenChange, itemCount, onAnalyze }: ReviewAnalyzeDialogProps) {
  const [choice, setChoice] = useState<ModelChoice>({ provider: '', model: '' });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <AnalyzeForm itemCount={itemCount} choice={choice} onChoiceChange={setChoice} onAnalyze={onAnalyze} />
      </DialogContent>
    </Dialog>
  );
}
