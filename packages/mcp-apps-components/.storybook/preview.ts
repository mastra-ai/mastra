import type { Preview } from '@storybook/react-vite';
import { CHAT_WIDTHS } from '../stories/mcp-app-story';

const preview: Preview = {
  globalTypes: {
    theme: {
      description: 'Theme the host hands the app',
      toolbar: {
        title: 'Theme',
        icon: 'mirror',
        items: [
          { value: 'dark', title: 'Dark' },
          { value: 'light', title: 'Light' },
        ],
        dynamicTitle: true,
      },
    },
    chatWidth: {
      description: 'Width of the chat column the app renders in',
      toolbar: {
        title: 'Chat width',
        icon: 'grow',
        items: Object.entries(CHAT_WIDTHS).map(([value, { title }]) => ({ value, title })),
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: {
    theme: 'dark',
    chatWidth: 'claude',
  },
  parameters: {
    layout: 'fullscreen',
    controls: { expanded: true },
  },
};

export default preview;
