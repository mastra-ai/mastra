import type { FactoryToolCatalog } from '@internal/factory-contract';

import { requestJson } from './request';

/** Every tool Factory's sessions get: its own, then the configured or Connect tools. */
export async function listToolCatalog(baseUrl: string): Promise<FactoryToolCatalog> {
  return requestJson<FactoryToolCatalog>(`${baseUrl}/web/factory/tools`);
}
