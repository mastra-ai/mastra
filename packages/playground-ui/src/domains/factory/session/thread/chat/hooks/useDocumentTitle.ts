import { useEffect } from 'react';

const DEFAULT_APP_TITLE = 'Mastra Factory';

/** Titles the tab `title | appTitle` while mounted; unmount gives the host its own title back. */
export function useDocumentTitle(title: string | undefined, appTitle = DEFAULT_APP_TITLE): void {
  useEffect(() => {
    const hostTitle = document.title;
    return () => {
      document.title = hostTitle;
    };
  }, []);
  useEffect(() => {
    document.title = title ? `${title} | ${appTitle}` : appTitle;
  }, [title, appTitle]);
}
