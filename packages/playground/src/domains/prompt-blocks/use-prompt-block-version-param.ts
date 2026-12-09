import { useSearchParams } from 'react-router';

/** The version picked in the edit page's version menu, kept in the URL; none means the latest. */
export function usePromptBlockVersionParam() {
  const [searchParams, setSearchParams] = useSearchParams();
  const versionId = searchParams.get('versionId') || undefined;

  const pickVersion = (id: string) => setSearchParams(id ? { versionId: id } : {});
  const clearVersion = () => setSearchParams({});

  return { versionId, pickVersion, clearVersion };
}
