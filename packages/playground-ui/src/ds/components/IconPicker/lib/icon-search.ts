export interface SearchableIcon {
  label: string;
  keywords: readonly string[];
}

/**
 * The names whose label or keywords contain every word of `query`, case-insensitive, in catalog order.
 * An empty query keeps every name.
 */
export function searchIcons<Name extends string>(
  names: readonly Name[],
  catalog: Readonly<Record<Name, SearchableIcon>>,
  query: string,
): Name[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return names.filter(name => {
    const texts = [catalog[name].label, ...catalog[name].keywords].map(text => text.toLocaleLowerCase());
    return words.every(word => texts.some(text => text.includes(word)));
  });
}
