import type {
  CheckCustomProviderBody,
  CustomProviderCheckFailure,
  CustomProviderInfo,
  FactoryWeb,
  SaveCustomProviderBody,
} from '@mastra/client-js';
import type { QueryClient, UseQueryOptions } from '@tanstack/react-query';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useFactoryWeb } from './context';
import { providersQueryOptions } from './use-factory-web';
import { factoryWebKeys } from './web-keys';

/** A custom endpoint's models join the catalog, so a write refreshes the provider list and the models too. */
function invalidateAfterWrite(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: factoryWebKeys.customProviders() }),
    queryClient.invalidateQueries({ queryKey: factoryWebKeys.providers() }),
    queryClient.invalidateQueries({ queryKey: factoryWebKeys.availableModels() }),
  ]);
}

/**
 * OpenAI-compatible providers the caller can reach: their own and their organization's, each tagged with
 * its `scope`. The API key is write-only; the server only ever reports `hasApiKey`.
 */
export function customProvidersQueryOptions(
  web: FactoryWeb,
): UseQueryOptions<
  CustomProviderInfo[],
  Error,
  CustomProviderInfo[],
  ReturnType<typeof factoryWebKeys.customProviders>
> {
  return queryOptions({
    queryKey: factoryWebKeys.customProviders(),
    // No abort signal: route loaders prefetch this read, and the page reuses the request.
    queryFn: async () => (await web.customProviders()).providers,
  });
}

export function useCustomProvidersQuery() {
  return useQuery(customProvidersQueryOptions(useFactoryWeb()));
}

/** Saves a custom provider, or refuses with the failure when `check` is set and the connection test fails. */
export function useSaveCustomProvider() {
  const web = useFactoryWeb();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: SaveCustomProviderBody) => web.saveCustomProvider(body),
    onSuccess: () => invalidateAfterWrite(queryClient),
  });
}

/** The parsed body of a failed request, from any client error that carries one. */
function errorBody(error: unknown): object | undefined {
  if (!(error instanceof Error) || !('body' in error)) return undefined;
  const body = error.body;
  return body && typeof body === 'object' ? body : undefined;
}

/** The machine code of a refused request (`header_refused`, `api_key_required`, ...), when the server sent one. */
export function refusalCode(error: unknown): string | undefined {
  const body = errorBody(error);
  const code = body && 'error' in body ? body.error : undefined;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Tests a custom endpoint: a draft from the form (with `url`), or a saved row (only `previousId`). A failing
 * check resolves with the failure as data; only a refused request rejects. Checking a saved row records its
 * `lastCheck`, so the list refetches to show the new status.
 */
export function useCheckCustomProvider() {
  const web = useFactoryWeb();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CheckCustomProviderBody) => web.checkCustomProvider(body),
    onSuccess: (_response, body) =>
      body.url === undefined
        ? queryClient.invalidateQueries({ queryKey: factoryWebKeys.customProviders() })
        : undefined,
  });
}

const CHECK_FAILURE_KINDS: ReadonlySet<string> = new Set<CustomProviderCheckFailure['kind']>([
  'http',
  'network',
  'timeout',
  'redirect',
  'invalid_response',
]);

function isCheckFailureKind(kind: unknown): kind is CustomProviderCheckFailure['kind'] {
  return typeof kind === 'string' && CHECK_FAILURE_KINDS.has(kind);
}

/**
 * The connection test failure of a save sent with `check: true`, read from its 422 body, or undefined for any
 * other error. The save wrote nothing in that case, so the caller can offer to save without the test.
 */
export function saveCheckFailure(error: unknown): CustomProviderCheckFailure | undefined {
  if (!(error instanceof Error) || !('status' in error) || error.status !== 422) return undefined;
  const body = errorBody(error);
  if (!body || !('error' in body) || body.error !== 'custom_endpoint_check_failed') return undefined;
  const failure = 'failure' in body ? body.failure : undefined;
  if (!failure || typeof failure !== 'object' || !('kind' in failure) || !('message' in failure)) return undefined;
  const { kind, message } = failure;
  if (!isCheckFailureKind(kind) || typeof message !== 'string') return undefined;
  const status = 'status' in failure && typeof failure.status === 'number' ? failure.status : undefined;
  const detail = 'detail' in failure && typeof failure.detail === 'string' ? failure.detail : undefined;
  return { kind, message, ...(status === undefined ? {} : { status }), ...(detail ? { detail } : {}) };
}

export interface RemoveCustomProviderArgs {
  id: string;
  /** The scope the provider is saved at. */
  scope: CustomProviderInfo['scope'];
}

export function useRemoveCustomProvider() {
  const web = useFactoryWeb();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, scope }: RemoveCustomProviderArgs) => web.removeCustomProvider(id, scope),
    onSuccess: () => invalidateAfterWrite(queryClient),
  });
}

/** The custom endpoint writes, each a promise that rejects when the server refuses it. */
export interface CustomProviderActions {
  save: (body: SaveCustomProviderBody) => Promise<Awaited<ReturnType<FactoryWeb['saveCustomProvider']>>>;
  check: (body: CheckCustomProviderBody) => Promise<Awaited<ReturnType<FactoryWeb['checkCustomProvider']>>>;
  remove: (args: RemoveCustomProviderArgs) => Promise<Awaited<ReturnType<FactoryWeb['removeCustomProvider']>>>;
}

/** The custom endpoint writes as promise actions, for the custom endpoint rows, form and dialog. */
export function useCustomProviderActions(): CustomProviderActions {
  const { mutateAsync: save } = useSaveCustomProvider();
  const { mutateAsync: check } = useCheckCustomProvider();
  const { mutateAsync: remove } = useRemoveCustomProvider();
  return { save, check, remove };
}

/** How long prefetched provider settings stay fresh: every credential write invalidates them anyway. */
const PROVIDER_SETTINGS_STALE_TIME = 30_000;

/**
 * Starts the provider settings' reads in the host's `queryClient`: the providers and the custom endpoints, both at
 * once. Resolves when both settled; a failed read is left for the page to show.
 */
export function prefetchProviderSettings(
  queryClient: QueryClient,
  web: FactoryWeb,
  { staleTime = PROVIDER_SETTINGS_STALE_TIME }: { staleTime?: number } = {},
): Promise<void> {
  return Promise.all([
    queryClient.prefetchQuery({ ...providersQueryOptions(web), staleTime }),
    queryClient.prefetchQuery({ ...customProvidersQueryOptions(web), staleTime }),
  ]).then(() => undefined);
}
