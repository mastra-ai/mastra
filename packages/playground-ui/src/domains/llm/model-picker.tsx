import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ModelPickerPanel } from './model-picker-panel';
import { modelPickerStyles } from './model-picker-styles';
import type {
  ModelPickerAddProvider,
  ModelPickerLeadingOption,
  ModelPickerProvider,
  ModelPickerValue,
} from './model-picker-types';
import { ProviderLogo } from './provider-logo';
import { Button } from '@/ds/components/Button';
import { comboboxTriggerClass } from '@/ds/components/Combobox/combobox-styles';
import { DIALOG_DRAWER_BREAKPOINT_PX } from '@/ds/components/Dialog/dialog-shell';
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from '@/ds/components/Drawer';
import { useFieldControlAria } from '@/ds/components/Field/field-control-aria';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { focusRing } from '@/ds/primitives/transitions';
import { useIsMobile } from '@/hooks/use-is-mobile';
import { cn } from '@/utils/cn';
import { formatModelName } from '@/utils/model';

export interface ModelPickerProps {
  /** Providers in display order, each with its models in display order. */
  providers: ModelPickerProvider[];
  value?: ModelPickerValue;
  onValueChange: (value: ModelPickerValue) => void;
  customModel?: (query: string) => ModelPickerValue | undefined;
  /** Marked "Default" in the list. */
  defaultModel?: ModelPickerValue;
  /** Trigger content. Defaults to the selected provider's icon and the model's readable name. */
  children?: ReactNode;
  renderProviderIcon?: (providerId: string) => ReactNode;
  /** Above the search field, e.g. the credential the selected model runs on. */
  header?: ReactNode;
  /**
   * Controls for the selected model below the list, e.g. its thinking level. Rendered outside the
   * command list so sliders and other inputs keep their own arrow-key handling.
   */
  settings?: ReactNode;
  /** A "+" at the end of the search field, e.g. a link to connect another provider. */
  addProvider?: ModelPickerAddProvider;
  /** An action at the end of the list that goes back to the default, e.g. clearing an override. Pass it only while there is something to reset. */
  reset?: { label: string; onClick: () => void };
  /** A choice listed first, above the models, e.g. "Auto" while `value` is unset. Picking it closes the picker. */
  leadingOption?: ModelPickerLeadingOption;
  /** Open filtered to the selected model's provider instead of "All". Suits large catalogs. */
  openOnSelectedProvider?: boolean;
  busy?: boolean;
  /** Shows the trigger as it always looks, but disabled, with this explaining why in its tooltip. */
  unavailableReason?: string;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  chevron?: boolean;
  /** `inline`: a ghost button sized to the model, for composers. `field`: a full-width select, for forms. */
  appearance?: 'inline' | 'field';
  triggerClassName?: string;
  'aria-label'?: string;
}

/** The trigger's leading mark: the provider's icon, or a warning triangle while the picked model can't run. */
function TriggerMark({ blocked, icon }: { blocked: boolean; icon: ReactNode }) {
  // `!`: a ghost button paints every icon inside it with its own icon color.
  if (blocked)
    return <IconExclamationTriangle aria-hidden className="size-icon-sm shrink-0 text-warning-foreground!" />;
  return <span className="flex shrink-0">{icon}</span>;
}

const defaultProviderIcon = (providerId: string) => <ProviderLogo providerId={providerId} size={14} />;
// The phone sheet's rows and filters are touch-sized (44px), so its logos grow with them.
const sheetProviderIcon = (providerId: string) => <ProviderLogo providerId={providerId} size={18} />;

/**
 * One trigger for provider and model: a ghost button with the provider's icon and the model's name. It
 * opens a searchable list filtered by provider: a popover beside the trigger, and the design system's
 * bottom Drawer on phones so it swipes closed. Searching looks across every provider.
 */
export function ModelPicker({
  providers,
  value,
  onValueChange,
  customModel,
  defaultModel,
  children,
  renderProviderIcon = defaultProviderIcon,
  header,
  settings,
  addProvider,
  reset,
  leadingOption,
  openOnSelectedProvider = false,
  busy,
  unavailableReason,
  side = 'top',
  align = 'end',
  chevron = true,
  appearance = 'inline',
  triggerClassName,
  'aria-label': ariaLabel,
}: ModelPickerProps) {
  const sheet = useIsMobile(DIALOG_DRAWER_BREAKPOINT_PX);
  const [open, setOpen] = useState(false);
  const selectedProvider = providers.find(provider => provider.id === value?.provider);
  // The picked model can't run: the trigger turns the warning color, a triangle in the logo's place.
  const blocked = Boolean(selectedProvider?.notice);
  const blockedId = useId();
  const close = () => setOpen(false);
  const select = (next: ModelPickerValue) => {
    close();
    if (next.provider !== value?.provider || next.model !== value?.model) onValueChange(next);
  };

  // Inside a design-system Field, the trigger is its control: clicking the Field's label focuses it. It keeps its own
  // name, which carries the picked model.
  const fieldControl = useFieldControlAria();
  const describedBy = [fieldControl['aria-describedby'], blocked && blockedId].filter(Boolean).join(' ');
  const triggerProps = {
    id: fieldControl.id,
    type: 'button' as const,
    disabled: busy,
    'aria-label': ariaLabel ?? (!children && value?.model ? `Model: ${formatModelName(value.model)}` : undefined),
    // A description, so it's read whatever name the trigger has (a caller's `aria-label` included).
    'aria-describedby': describedBy || undefined,
    'aria-invalid': fieldControl['aria-invalid'],
    'aria-busy': busy,
    title: value ? `${value.provider}/${value.model}` : undefined,
  };
  const field = appearance === 'field';
  const triggerClass = field
    ? comboboxTriggerClass({ variant: 'default', size: 'md', className: cn('gap-1.5', triggerClassName) })
    : cn('max-w-full min-w-0 gap-1.5', triggerClassName);
  const triggerContent = (
    <>
      {children ?? (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="sr-only">Model: </span>
          {value?.provider ? <TriggerMark blocked={blocked} icon={renderProviderIcon(value.provider)} /> : null}
          <span
            className={cn('truncate max-sm:max-w-28', blocked && 'text-warning-foreground')}
            data-composer-line-hidden={value?.provider ? true : undefined}
          >
            {value?.model ? formatModelName(value.model) : 'Select model'}
          </span>
        </span>
      )}
      {blocked ? (
        <span id={blockedId} className="sr-only">
          Can't run
        </span>
      ) : null}
      {chevron && (
        <IconChevronDownMedium
          aria-hidden
          className="size-icon-xs shrink-0"
          data-composer-line-hidden={children || value?.provider ? true : undefined}
        />
      )}
    </>
  );

  // A form field reuses the combobox trigger's look; elsewhere it's a ghost button sized to the model.
  const triggerElement = field ? (
    <button type="button" className={triggerClass}>
      {triggerContent}
    </button>
  ) : (
    <Button variant="ghost" size="sm" className={triggerClass}>
      {triggerContent}
    </Button>
  );

  if (unavailableReason) {
    const name = ariaLabel ?? (value?.model ? `Model: ${formatModelName(value.model)}` : 'Model');
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              role="button"
              tabIndex={0}
              aria-disabled="true"
              aria-label={`${name}. ${unavailableReason}`}
              className={cn(
                'inline-flex max-w-full min-w-0 cursor-not-allowed rounded-full',
                field && 'w-full',
                focusRing,
              )}
            />
          }
        >
          {/* Inert so the wrapper takes the pointer: a disabled button swallows the hover the tooltip needs. */}
          {field ? (
            <button
              type="button"
              disabled
              aria-hidden
              tabIndex={-1}
              className={cn(triggerClass, 'pointer-events-none')}
            >
              {triggerContent}
            </button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled
              aria-hidden
              tabIndex={-1}
              className={cn(triggerClass, 'pointer-events-none')}
            >
              {triggerContent}
            </Button>
          )}
        </TooltipTrigger>
        <TooltipContent side={side} className="max-w-64">
          {unavailableReason}
        </TooltipContent>
      </Tooltip>
    );
  }

  const panel = (
    <ModelPickerPanel
      providers={providers}
      value={value}
      defaultModel={defaultModel}
      onSelect={select}
      customModel={customModel}
      initialProviderFilter={openOnSelectedProvider ? selectedProvider?.id : undefined}
      renderProviderIcon={sheet && renderProviderIcon === defaultProviderIcon ? sheetProviderIcon : renderProviderIcon}
      header={header}
      settings={settings}
      addProvider={addProvider}
      reset={
        reset && {
          label: reset.label,
          onClick: () => {
            close();
            reset.onClick();
          },
        }
      }
      leadingOption={
        leadingOption && {
          ...leadingOption,
          onSelect: () => {
            close();
            leadingOption.onSelect();
          },
        }
      }
      onAddProvider={close}
      sheet={sheet}
    />
  );

  if (sheet) {
    return (
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerTrigger {...triggerProps} render={triggerElement}>
          {triggerContent}
        </DrawerTrigger>
        {/* Focusing search on open would raise the keyboard over the sheet; it stays one tap away. */}
        <DrawerContent
          showCloseButton={false}
          initialFocus={false}
          className="pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        >
          <DrawerTitle className="sr-only">Choose a model</DrawerTitle>
          {panel}
          {/* Fills the drawer's 3rem swipe bleed below the screen edge, as Dialog does. */}
          <div aria-hidden className="h-12 shrink-0" />
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger {...triggerProps} render={triggerElement} />
      <PopoverContent
        side={side}
        align={align}
        className={modelPickerStyles.popup}
        // A touch open (e.g. a tablet) would raise the keyboard over the list; search stays one tap away.
        initialFocus={openType => openType !== 'touch'}
      >
        {panel}
      </PopoverContent>
    </Popover>
  );
}
