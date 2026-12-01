import { Button } from '@mastra/playground-ui/components/Button';
import { CodeEditor, languageForPath } from '@mastra/playground-ui/components/CodeEditor';
import { Input } from '@mastra/playground-ui/components/Input';
import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { Suspense } from 'react';

import { newSkillFilePath } from './skillFileDraft';
import type { SkillFile } from './skillFileDraft';

/** The files a skill bundles next to its SKILL.md, which agents read with the skill. Binary files are listed only. */
export function SkillFiles({
  files,
  binaryFiles = {},
  readOnly,
  onChange,
}: {
  files: SkillFile[];
  binaryFiles?: Record<string, number>;
  readOnly: boolean;
  onChange: (files: SkillFile[]) => void;
}) {
  const binaryPaths = Object.keys(binaryFiles).sort();
  if (readOnly && files.length === 0 && binaryPaths.length === 0) return null;
  const update = (index: number, change: Partial<SkillFile>) =>
    onChange(files.map((file, i) => (i === index ? { ...file, ...change } : file)));

  return (
    <section aria-label="Files" className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <Txt as="h3" variant="body" tone="ink">
            Files
          </Txt>
          <Txt variant="caption" tone="muted">
            References, scripts, and templates agents can read when they use this skill.
          </Txt>
        </div>
        {!readOnly && (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            onClick={() => onChange([...files, { path: newSkillFilePath(files), content: '' }])}
          >
            Add file
          </Button>
        )}
      </div>
      {files.map((file, index) => (
        // Paths change as they are typed, so the position keys each file.
        <SkillFileRow
          key={index}
          file={file}
          readOnly={readOnly}
          onChange={change => update(index, change)}
          onRemove={() => onChange(files.filter((_, i) => i !== index))}
        />
      ))}
      {binaryPaths.map(filePath => (
        <div key={filePath} className="flex flex-wrap items-baseline gap-x-2">
          <Txt variant="body" font="mono" className="min-w-0 break-all">
            {filePath}
          </Txt>
          <Txt variant="caption" tone="muted">
            Binary file, {formatBytes(binaryFiles[filePath])}. Agents can read it; it can't be edited here.
          </Txt>
        </div>
      ))}
    </section>
  );
}

function SkillFileRow({
  file,
  readOnly,
  onChange,
  onRemove,
}: {
  file: SkillFile;
  readOnly: boolean;
  onChange: (change: Partial<SkillFile>) => void;
  onRemove: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        {readOnly ? (
          <Txt variant="body" font="mono" className="min-w-0 break-all">
            {file.path}
          </Txt>
        ) : (
          <>
            <Input
              aria-label="File path"
              value={file.path}
              onChange={event => onChange({ path: event.target.value.trim() })}
              className="min-w-0 flex-1"
            />
            <Button size="sm" variant="ghost" aria-label={`Remove ${file.path}`} onClick={onRemove}>
              Remove
            </Button>
          </>
        )}
      </div>
      {/* Highlighting for some languages loads on demand; only this editor waits for it. */}
      <Suspense fallback={<Spinner size="sm" />}>
        <CodeEditor
          aria-label={`Contents of ${file.path}`}
          value={file.content}
          language={languageForPath(file.path) ?? 'text'}
          editable={!readOnly}
          lineWrapping
          onChange={content => onChange({ content })}
        />
      </Suspense>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
