export interface SearchableIcon {
  label: string;
  keywords: readonly string[];
}

/**
 * The names whose label or keywords contain every word of `query`, case-insensitive, in catalog order.
 * An empty query keeps every name. Locale-free casing: the catalog is English, and a Turkish locale would lower `I` to `ı`.
 */
export function searchIcons<Name extends string>(
  names: readonly Name[],
  catalog: Readonly<Record<Name, SearchableIcon>>,
  query: string,
): Name[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return names.filter(name => {
    const texts = [catalog[name].label, ...catalog[name].keywords].map(text => text.toLowerCase());
    return words.every(word => texts.some(text => text.includes(word)));
  });
}
