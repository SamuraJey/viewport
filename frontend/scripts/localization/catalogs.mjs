const placeholders = (text) => new Set(Array.from(text.matchAll(/\{(\w+)\}/gu), ([, name]) => name));

export async function catalogErrors(locales) {
  if (!locales.length) return ['No registered translation catalog loaders were found'];
  const errors = [];
  let base;
  for (const { tag, load } of locales) {
    if (!load) throw new Error(`${tag}: missing catalog loader`);
    let catalog;
    let domains;
    try {
      ({ default: catalog, domains } = await load());
    } catch (cause) {
      throw new Error(`${tag}: catalog loader failed`, { cause });
    }

    const owners = new Map();
    for (const [domain, entries] of Object.entries(domains)) {
      for (const key of Object.keys(entries)) {
        const owner = owners.get(key);
        if (owner !== undefined)
          errors.push(`${tag}: ${JSON.stringify(key)} is defined in both ${owner} and ${domain}`);
        else owners.set(key, domain);
      }
    }

    const allowed = new Intl.PluralRules(tag).resolvedOptions().pluralCategories;
    for (const [key, value] of Object.entries(catalog)) {
      const label = `${tag}/${owners.get(key)}: ${JSON.stringify(key)}`;
      const expected = placeholders(key);
      const checkText = (text, location) => {
        if (typeof text !== 'string' || !text.trim()) {
          errors.push(`${location}: expected a nonblank translation string`);
          return;
        }
        const actual = placeholders(text);
        if (actual.size !== expected.size || [...expected].some((name) => !actual.has(name)))
          errors.push(`${location}: placeholder mismatch`);
      };
      if (typeof value === 'string') {
        checkText(value, label);
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        if (!expected.has('count')) errors.push(`${label}: plural key must include {count}`);
        if (!Object.hasOwn(value, 'other')) errors.push(`${label}: plural entry lacks other`);
        for (const [category, text] of Object.entries(value)) {
          const form = `${label} (${category})`;
          if (!allowed.includes(category)) errors.push(`${form}: invalid plural category`);
          checkText(text, form);
        }
      } else {
        errors.push(`${label}: expected a string or plural object`);
      }
    }

    if (!base) {
      base = { tag, catalog };
      continue;
    }
    for (const key of Object.keys(base.catalog))
      if (!Object.hasOwn(catalog, key)) errors.push(`${tag}: missing base key ${JSON.stringify(key)} from ${base.tag}`);
    for (const key of Object.keys(catalog))
      if (!Object.hasOwn(base.catalog, key)) errors.push(`${tag}: extra key ${JSON.stringify(key)} absent from ${base.tag}`);
  }
  return errors;
}
