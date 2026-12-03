import type { ReactNode } from 'react';
import type { ButtonProps, IconButtonSize, TextButtonSize } from '../Button';
import { Button } from '../Button';
import { CopyIcon, CopyLabel, CopyTooltip } from './copy-feedback';
import { copyLabels } from './copy-labels';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';

type CopyButtonBaseProps = {
  content: string;
  /**
   * What it copies, e.g. "session URL": the button is "Copy session URL" until it's copied, then "Session URL copied",
   * in its name, tooltip and what a screen reader hears. Without it, "Copy" and "Copied".
   */
  label?: string;
  className?: string;
  variant?: ButtonProps['variant'];
  disabled?: boolean;
  /** Shown until it's copied. Default: the copy icon. */
  icon?: ReactNode;
  /** @deprecated Use `label`, which also says what was copied once it's copied. */
  tooltip?: string;
  /** @deprecated Copying no longer shows a toast, so this does nothing. */
  copyMessage?: string;
  /** @deprecated Copying no longer shows a toast, so this does nothing. */
  showToast?: boolean;
};

type CopyIconButtonProps = CopyButtonBaseProps & {
  children?: undefined;
  size?: IconButtonSize;
};

type CopyTextButtonProps = CopyButtonBaseProps & {
  /** The button's text, e.g. "Copy prompt". It reads "Copied" once copied, in the same width. */
  children: string;
  size?: TextButtonSize;
};

export type CopyButtonProps = CopyIconButtonProps | CopyTextButtonProps;

/** Copies `content`, and says so in place: its icon turns into a checkmark and its tooltip or text says it's copied. */
export function CopyButton(props: CopyButtonProps) {
  const { content, label, className, variant, disabled, children, icon, tooltip } = props;
  const { status, handleCopy } = useCopyToClipboard({ text: content, label });
  const buttonProps = { type: 'button', variant, className, disabled, onClick: handleCopy } as const;

  if (children !== undefined) {
    const button = (
      <Button {...buttonProps} size={props.size} icon={<CopyIcon status={status} icon={icon} />}>
        <CopyLabel status={status}>{children}</CopyLabel>
      </Button>
    );
    if (!tooltip) return button;
    return (
      <CopyTooltip status={status} label={label} tooltip={tooltip}>
        {button}
      </CopyTooltip>
    );
  }

  return (
    <CopyTooltip status={status} label={label} tooltip={tooltip}>
      <Button {...buttonProps} size={props.size ?? 'icon-sm'} aria-label={tooltip ?? copyLabels(label).idle}>
        <CopyIcon status={status} icon={icon} />
      </Button>
    </CopyTooltip>
  );
}
