import { describe, it } from 'node:test';
import { RuleTester } from 'oxlint/plugins-dev';
import plugin from './oxlint-plugin.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'tsx' } } });

const jsx = 'no-untranslated-jsx';
tester.run(jsx, plugin.rules[jsx], {
  valid: [
    '<><span>MB</span><span>API</span><span>PNG</span><span>Viewport</span><span>50 MB</span><option value="original" /></>',
    `<kbd>{isMacPlatform ? '⌘' : 'Ctrl'}</kbd>`,
    `<Picker title={target?.kind === 'photo' ? t('Download photo') : t('Download files')}
      label={Boolean('technical flag') && t('Gallery settings')}
      hint={(ignore('not displayed'), t('Displayed'))} />`,
  ],
  invalid: [
    {
      code: '<><span>Hello</span><span>world</span><button aria-label="Open settings" /><Picker triggerAriaLabel="Choose layout" label="Masonry" /><img alt="Mountain at dawn" /></>',
      errors: [
        /Untranslated JSX text "Hello"/u, /Untranslated JSX text "world"/u,
        /Untranslated aria-label prop/u, /Untranslated triggerAriaLabel prop/u,
        /Untranslated label prop/u, /Untranslated alt prop/u,
      ],
    },
    {
      code: `<Picker title={target?.kind === 'photo' ? t('Download photo') : t('Download files')}
        label={Boolean('technical flag') && 'Gallery settings'}
        placeholder={draft.name ?? 'Name this gallery'}
        tooltip={'Open gallery ' + draft.name}
        description={draft.description || ('Describe gallery' as string)}
        hint={(ignore('not displayed'), \`Visible hint\`)} />`,
      errors: [
        /label prop "Gallery settings"/u, /placeholder prop "Name this gallery"/u,
        /tooltip prop "Open gallery"/u, /description prop "Describe gallery"/u, /hint prop "Visible hint"/u,
      ],
    },
  ],
});

const eager = 'no-eager-translation';
const eagerCall = /Module-scope eager t\(\) call/u;
const eagerFormatter = /Module-scope locale-dependent formatter/u;
tester.run(eager, plugin.rules[eager], {
  valid: [
    `function getOptions() { return [{ label: t('Masonry') }]; }
    const renderLater = () => t('Masonry');
    promise.then(() => t('Masonry'));
    const copy = { get layout() { return t('Masonry'); } };`,
    `class Example {
      label = t('Masonry');
      render() { return t('Masonry'); }
      static get label() { return t('Masonry'); }
      #privateMethod() { return t('Masonry'); }
    }`,
    `let cachedLocale;
    let formatter;
    function format(value) {
      const locale = getLocale();
      if (locale !== cachedLocale) {
        cachedLocale = locale;
        formatter = new Intl.NumberFormat(locale);
      }
      return formatter.format(value);
    }
    const protocolFormatter = new Intl.NumberFormat('en-US');`,
  ],
  invalid: [
    {
      code: `const options = [{ label: t('Masonry') }];
        const labels = options.map(() => ({ label: t('Masonry') }));
        const initial = (() => t('Masonry'))();
        const fallback = translateKnownMessage(detail, 'Masonry');`,
      errors: [eagerCall, eagerCall, eagerCall, /Module-scope eager translateKnownMessage\(\) call/u],
    },
    {
      code: `@register(t('Masonry'))
        class Example {
          static layout = t('Masonry');
          static { this.layout = t('Masonry'); }
          [t('Masonry')]() {}
        }
        const copy = { [t('Masonry')]() {} };`,
      errors: [eagerCall, eagerCall, eagerCall, eagerCall, eagerCall],
    },
    {
      code: `import { locale as activeLanguage, getLocale as readLanguage } from './i18n';
        const date = new Intl.DateTimeFormat(activeLanguage);
        const number = Intl['NumberFormat'](readLanguage());
        const collator = new Intl.Collator([state.locale, locale]);`,
      errors: [eagerFormatter, eagerFormatter, eagerFormatter],
    },
  ],
});
