import { createContext } from 'react';

import type { TextRole } from '@/ds/tokens';

// `inline` sits next to caption or body text, e.g. in a table row. `xl` (64px) is a profile's hero avatar.
export type AvatarSize = 'xs' | 'inline' | 'sm' | 'md' | 'lg' | 'xl' | 'control';

export const avatarSizeClasses: Record<AvatarSize, string> = {
  xs: 'size-avatar-xs',
  inline: 'size-avatar-inline',
  sm: 'size-avatar-sm',
  md: 'size-avatar-md',
  lg: 'size-avatar-lg',
  xl: 'size-16',
  control: 'size-control-md',
};

export const avatarTextClasses: Record<AvatarSize, string> = {
  xs: 'text-meta',
  inline: 'text-meta',
  sm: 'text-caption',
  md: 'text-body-sm',
  lg: 'text-body',
  xl: 'text-display',
  control: 'text-body-sm',
};

export const avatarInitialVariants: Record<AvatarSize, TextRole> = {
  xs: 'meta',
  inline: 'meta',
  sm: 'column',
  md: 'heading',
  lg: 'title',
  xl: 'display-lg',
  control: 'subheading',
};

export const avatarIconClasses: Record<AvatarSize, string> = {
  xs: '[&>svg]:hidden',
  inline: '[&>svg]:size-[11px]',
  sm: '[&>svg]:size-icon-xs',
  md: '[&>svg]:size-icon-sm',
  lg: '[&>svg]:size-icon-sm',
  xl: '[&>svg]:size-icon-lg',
  control: '[&>svg]:size-icon-sm',
};

export const AvatarSizeContext = createContext<AvatarSize | undefined>(undefined);
