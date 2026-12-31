import type { WritableMount } from './writable-mount';
import { mountLabel } from './writable-mount';
import { Card, CardContent } from '@/ds/components/Card';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { IconFolder1 } from '@/ds/icons/central/IconFolder1';

export interface MountSelectProps {
  mounts: WritableMount[];
  value?: string;
  onValueChange: (path: string) => void;
}

/** Picks the mount a skill installs to. */
export function MountSelect({ mounts, value, onValueChange }: MountSelectProps) {
  return (
    <Card>
      <CardContent>
        <Field orientation="horizontal">
          <IconFolder1 tone="muted" className="size-icon-md shrink-0" />
          <FieldLabel>Install to</FieldLabel>
          <Select value={value} onValueChange={onValueChange}>
            <SelectTrigger className="flex-1">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {mounts.map(mount => (
                <SelectItem key={mount.path} value={mount.path}>
                  {mountLabel(mount)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </CardContent>
    </Card>
  );
}
