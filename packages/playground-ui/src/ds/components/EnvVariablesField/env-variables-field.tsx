import type { ReactNode } from 'react';
import { InputGroup, InputGroupAddon, InputGroupButton } from '../InputGroup/input-group';
import { Txt } from '../Txt';
import { maskSecret } from './mask-secret';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconEyeOpen } from '@/ds/icons/central/IconEyeOpen';
import { IconEyeSlash } from '@/ds/icons/central/IconEyeSlash';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { cn } from '@/lib/utils';

export interface EnvVariable {
  name: string;
  /** What goes after `=`. Leave it out for a line to fill in, and give an `example` to show instead. */
  value?: string;
  /** Shown muted where the value goes, e.g. `sk-ant-…`. Never copied. */
  example?: string;
  /** Masked until revealed, like an API key. */
  secret?: boolean;
}

export interface EnvVariablesFieldProps {
  variables: EnvVariable[];
  /** With a secret line: whether it shows in full. The reveal button shows once this and `onRevealedChange` are set. */
  revealed?: boolean;
  onRevealedChange?: (revealed: boolean) => void;
  /** Runs after the lines are copied. */
  onCopy?: () => void;
  /** More buttons beside Copy, e.g. saving the key in a password manager. */
  actions?: ReactNode;
  className?: string;
}

/** After `=`: the value (masked while it's a hidden secret), else the muted example. */
function EnvValue({ value, example, masked }: { value?: string; example?: string; masked: boolean }) {
  if (value) return <span className="syntax-string">{masked ? maskSecret(value) : value}</span>;
  if (example) return <span className="text-placeholder select-none">{example}</span>;
  return null;
}

/**
 * Environment variables to paste into `.env`, in code colors, copied all together. A value can be a secret, masked
 * until revealed, or left for the reader to fill in, with an example in its place. One line is a pill like any
 * field; several lines make a block.
 */
export function EnvVariablesField({
  variables,
  revealed = false,
  onRevealedChange,
  onCopy,
  actions,
  className,
}: EnvVariablesFieldProps) {
  const text = variables.map(({ name, value }) => `${name}=${value ?? ''}`).join('\n');
  const { isCopied, copyToClipboard } = useCopyToClipboard({ text, showToast: false });
  const hasSecret = variables.some(variable => variable.secret && variable.value);
  const block = variables.length > 1;
  return (
    <InputGroup
      size="lg"
      aria-label="Environment variables"
      className={cn('min-w-0 flex-1', block && 'h-auto items-start rounded-2xl', className)}
    >
      <div
        className={cn(
          'flex min-w-0 flex-1 flex-col pl-3',
          block && 'py-2',
          revealed || !hasSecret ? 'select-all' : 'select-none',
        )}
      >
        {variables.map(({ name, value, example, secret }) => (
          <Txt
            key={name}
            as="span"
            variant="body-sm"
            font="mono"
            translate="no"
            className="overflow-hidden text-ellipsis whitespace-nowrap"
          >
            <span className="syntax-name">{name}</span>
            <span className="syntax-comment">=</span>
            <EnvValue value={value} example={example} masked={Boolean(secret) && !revealed} />
          </Txt>
        ))}
      </div>
      <InputGroupAddon align="inline-end" className={cn('gap-1 has-[>button]:pr-1', block && 'pt-1')}>
        {hasSecret && onRevealedChange ? (
          <InputGroupButton
            size="icon-sm"
            variant="ghost"
            tooltip={revealed ? 'Hide' : 'Show'}
            aria-label={revealed ? 'Hide key' : 'Show key'}
            onClick={() => onRevealedChange(!revealed)}
          >
            {revealed ? <IconEyeSlash /> : <IconEyeOpen />}
          </InputGroupButton>
        ) : null}
        <InputGroupButton
          size="icon-sm"
          variant="ghost"
          tooltip={isCopied ? 'Copied' : 'Copy'}
          aria-label={isCopied ? 'Copied' : block ? 'Copy variables' : `Copy ${variables[0]?.name ?? 'variable'}`}
          onClick={() => {
            copyToClipboard(text);
            onCopy?.();
          }}
        >
          {isCopied ? <IconCheckmark2Medium /> : <IconSquareBehindSquare1 />}
        </InputGroupButton>
        {actions}
      </InputGroupAddon>
    </InputGroup>
  );
}
