/**
 * Card roles guessed from the fields an API really returns (from the catalog), for migrated V1 sections that named none.
 * Mirrors `postman/src/modules/testapp/native/v2/roles.js`. Pure: never invents a field, returns nothing when unsure.
 */
export interface RoleField {
  path: string;
  kind: 'image' | 'text' | 'number' | 'boolean' | 'other';
}
export interface CardRoles {
  title?: string;
  image?: string;
  price?: string;
  subtitle?: string;
}

const leaf = (f: RoleField) => f.path.split('.').pop() || f.path;

export function guessCardRoles(fields: RoleField[] | undefined | null): CardRoles {
  if (!fields?.length) return {};
  const text = fields.filter((f) => f.kind === 'text');
  const image = fields.find((f) => f.kind === 'image');
  const title =
    text.find((f) => /^(title|name|label|heading)$/i.test(leaf(f))) ||
    text.find((f) => /(title|name|label)/i.test(leaf(f)) && !/(^|_)(id|url)$/i.test(leaf(f))) ||
    text.find((f) => !/(^|_)(id|uuid|url|email|phone|status|date|created|updated)/i.test(leaf(f)));
  const price = fields.find((f) => f.kind === 'number' && /^(price|amount|cost|total|fee|fare|salary|balance)$/i.test(leaf(f)));
  const subtitle = text.find((f) => f !== title && /^(subtitle|description|summary|category|brand|city|author|type)$/i.test(leaf(f)));
  return {
    ...(title ? { title: title.path } : {}),
    ...(image ? { image: image.path } : {}),
    ...(price ? { price: price.path } : {}),
    ...(subtitle ? { subtitle: subtitle.path } : {}),
  };
}

/** Roles the person set by hand always win; a guess only fills the roles that are missing. */
export function mergeRoles(explicit: Record<string, string | undefined> | undefined, guessed: CardRoles): CardRoles {
  const given = Object.fromEntries(Object.entries(explicit || {}).filter(([, v]) => typeof v === 'string' && v));
  return { ...guessed, ...given };
}

/** The lookup the migration uses: the item fields of the response array a section reads, from the API catalog. */
export function fieldsResolverFromCatalog(catalog: { endpoints: { actionIds: string[]; arrays: { path: string[]; fields: RoleField[] }[] }[] } | undefined | null) {
  if (!catalog?.endpoints) return undefined;
  return (sec: { action?: string; dataPath?: string[] }): RoleField[] | undefined => {
    if (!sec?.action) return undefined;
    const ep = catalog.endpoints.find((e) => e.actionIds.includes(sec.action as string));
    const want = (sec.dataPath || []).join('.');
    return ep?.arrays.find((a) => a.path.join('.') === want)?.fields;
  };
}
