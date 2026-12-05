import type { ReactNode } from 'react';
import type { ButtonProps, IconButtonSize, TextButtonSize } from '../Button';
import { Button } from '../Button';
import { CopyIcon, CopyLabel, CopyTooltip } from './copy-feedback';
import { copyLabels } from './copy-labels';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';

type CopyButtonBaseProps = {
  content: string;
  /**
   * What it copies, e.g. "session URL": "Session URL copied" once it's copied, and what a screen reader hears. An icon
   * button is also named and tooltipped "Copy session URL". Without it, "Copy" and "Copied".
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
  /**
   * The button's text, e.g. "Copy prompt". Once copied it reads "Prompt copied" with a `label`, or "Copied", in the same
   * width.
   */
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
        <CopyLabel status={status} {...textLabels(label)}>
          {children}
        </CopyLabel>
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

/** A labeled text button names what it copied, like its tooltip would; without a label it keeps "Copied". */
function textLabels(label?: string) {
  if (!label) return {};
  const { copied, failed } = copyLabels(label);
  return { copied, failed };
}
