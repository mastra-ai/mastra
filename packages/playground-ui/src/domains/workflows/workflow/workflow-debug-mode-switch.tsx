import { useContext } from 'react';
import { WorkflowRunContext } from '../context/workflow-run-context';
import { Field, FieldContent, FieldDescription, FieldLabel } from '@/ds/components/Field';
import { Switch } from '@/ds/components/Switch';

export function WorkflowDebugModeSwitch() {
  const { debugMode, setDebugMode } = useContext(WorkflowRunContext);

  return (
    <Field orientation="horizontal" className="min-w-0">
      <Switch checked={debugMode} onCheckedChange={setDebugMode} />
      <FieldContent>
        <FieldLabel size="smaller">Step by step</FieldLabel>
        <FieldDescription>Pause to inspect outputs</FieldDescription>
      </FieldContent>
    </Field>
  );
}
