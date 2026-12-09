import { describe, expect, it } from 'vitest';

import { FACTORY_TOOL_ANNOTATIONS } from '../tools/annotations.js';
import { factoryMcpToolCatalog } from './catalog.js';

describe('factoryMcpToolCatalog', () => {
  it('lists every annotated tool but the ones MCP clients never get, each with a title', () => {
    const catalog = factoryMcpToolCatalog();
    const names = catalog.map(tool => tool.name);

    expect(names).not.toContain('factory_message_origin');
    expect(names).toEqual(Object.keys(FACTORY_TOOL_ANNOTATIONS).filter(name => name !== 'factory_message_origin'));
    for (const tool of catalog) expect(tool.title).not.toBe('');
  });

  it('marks lookups read-only and writes not', () => {
    const catalog = factoryMcpToolCatalog();

    expect(catalog.find(tool => tool.name === 'fetch')?.readOnly).toBe(true);
    expect(catalog.find(tool => tool.name === 'factory_transition_work_item')?.readOnly).toBe(false);
  });
});
