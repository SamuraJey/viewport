type Plural = { other: string } & Partial<Record<Intl.LDMLPluralRule, string>>;
export type Catalog = Record<string, string | Plural>;
export type CatalogModule = { default: Catalog; domains: Record<string, Catalog> };

export function mergeDomains<Domains extends CatalogModule['domains']>(
  domains: Domains,
): { [Domain in keyof Domains as keyof Domains[Domain]]: Catalog[string] } {
  return Object.assign(Object.create(null), ...Object.values(domains));
}
