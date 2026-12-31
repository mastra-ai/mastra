import type { ComponentType, CSSProperties } from 'react';

export type SceneProps = { id: string };

export type SceneHue = 'purple' | 'blue' | 'green' | 'orange' | 'pink' | 'yellow';

export type Scene = {
  Scene: ComponentType<SceneProps>;
  viewBox: string;
  width: number;
  height: number;
  hue: SceneHue;
};

type SceneStyle = CSSProperties & { [key: `--${string}`]: string };

export const s = (style: SceneStyle): CSSProperties => style;
