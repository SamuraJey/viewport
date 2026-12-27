const technicalText = /^(?:[A-Z]{2,6}|(?:\d+(?:\.\d+)?\s*)?(?:B|KB|MB|GB|TB|px|rem|em|%|ms|s|fps)|Ctrl|Viewport|Unsplash|Google)$/u;
const copyProp = /^alt$|(?:label|title|description|placeholder|caption|tooltip|hint|message|copy|text)$/iu;
const wrappers = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'ChainExpression']);
const isCopy = (text) => /\p{L}{2}/u.test(text) && !technicalText.test(text);

function jsxTarget(node) {
  // Follow only expressions that can supply the displayed value, not predicates or call arguments.
  for (let parent; (parent = node.parent); node = parent) {
    switch (parent.type) {
      case 'JSXAttribute':
        return parent.name.type === 'JSXIdentifier' && copyProp.test(parent.name.name) ? parent.name.name : undefined;
      case 'JSXElement':
      case 'JSXFragment':
        return node.type === 'JSXExpressionContainer' ? 'JSX text' : undefined;
      case 'JSXExpressionContainer':
        break;
      case 'ConditionalExpression':
        if (parent.test === node) return;
        break;
      case 'LogicalExpression':
        if (parent.operator === '&&' && parent.left === node) return;
        break;
      case 'BinaryExpression':
        if (parent.operator !== '+') return;
        break;
      case 'SequenceExpression':
        if (parent.expressions.at(-1) !== node) return;
        break;
      default:
        if (!wrappers.has(parent.type) || parent.expression !== node) return;
    }
  }
}

const synchronousMethods = new Set(['map', 'flatMap', 'forEach', 'filter', 'some', 'every', 'reduce', 'reduceRight', 'sort']);
const formatters = new Set(['DateTimeFormat', 'NumberFormat', 'RelativeTimeFormat', 'PluralRules', 'Collator']);
const isCall = (node) => node?.type === 'CallExpression' || node?.type === 'NewExpression';
const memberName = (node) => node?.type === 'MemberExpression'
  ? (node.computed ? node.property.value : node.property.name)
  : undefined;

function unwrap(node) {
  while (wrappers.has(node?.type)) node = node.expression;
  return node;
}

function eagerFunction(node) {
  while (wrappers.has(node.parent?.type) && node.parent.expression === node) node = node.parent;
  const call = node.parent;
  return isCall(call) && (call.callee === node || (
    call.type === 'CallExpression' && synchronousMethods.has(memberName(unwrap(call.callee))) && call.arguments.includes(node)
  ));
}

function runsAtModuleScope(node) {
  for (let parent; (parent = node.parent); node = parent) {
    if (parent.type === 'Program') return true;
    if (parent.type === 'FunctionDeclaration') return false;
    if ((parent.type === 'ArrowFunctionExpression' || parent.type === 'FunctionExpression') && !eagerFunction(parent)) return false;
    if ((parent.type === 'PropertyDefinition' || parent.type === 'AccessorProperty') && !parent.static && parent.value === node) return false;
  }
  return false;
}

export default {
  meta: { name: 'localization' },
  rules: {
    'no-untranslated-jsx': {
      create(context) {
        function reportExpression(node, value) {
          if (typeof value !== 'string') return;
          const text = value.trim();
          if (!isCopy(text)) return;
          const target = jsxTarget(node);
          if (target) context.report({ node, message: `Untranslated ${target === 'JSX text' ? target : `${target} prop`} ${JSON.stringify(text)}; use t()` });
        }
        return {
          JSXText(node) {
            const text = node.value.replace(/\s+/gu, ' ').trim();
            if (isCopy(text)) context.report({ node, message: `Untranslated JSX text ${JSON.stringify(text)}; use t()` });
          },
          Literal(node) { reportExpression(node, node.value); },
          TemplateLiteral(node) {
            if (!node.expressions.length) reportExpression(node, node.quasis[0].value.cooked);
          },
        };
      },
    },
    'no-eager-translation': {
      create(context) {
        const localeNames = new Set(['locale']);
        const localeGetters = new Set(['getLocale', 'useLocale']);
        const translators = new Set(['t', 'translateKnownMessage']);
        const reported = new WeakSet();
        function checkFormatter(node) {
          // Start at a locale reference and inspect ancestors, never rescan an argument subtree.
          for (let call; (call = node.parent); node = call) {
            if (!isCall(call) || call.arguments[0] !== node || reported.has(call)) continue;
            const callee = unwrap(call.callee);
            if (callee.type !== 'MemberExpression' || callee.object.name !== 'Intl' || !formatters.has(memberName(callee))) continue;
            if (runsAtModuleScope(call)) {
              reported.add(call);
              context.report({ node: call, message: 'Module-scope locale-dependent formatter; create it from the active locale when needed' });
            }
          }
        }
        return {
          Program(node) {
            for (const declaration of node.body) {
              if (declaration.type !== 'ImportDeclaration') continue;
              for (const specifier of declaration.specifiers) {
                if (specifier.type !== 'ImportSpecifier') continue;
                const name = specifier.imported.name ?? specifier.imported.value;
                for (const names of [localeNames, localeGetters, translators]) {
                  if (names.has(name)) names.add(specifier.local.name);
                }
              }
            }
          },
          Identifier(node) {
            if (localeNames.has(node.name)) checkFormatter(node);
          },
          MemberExpression(node) {
            if (memberName(node) === 'locale') checkFormatter(node);
          },
          CallExpression(node) {
            const callee = unwrap(node.callee);
            if (callee.type !== 'Identifier') return;
            if (localeGetters.has(callee.name)) checkFormatter(node);
            if (translators.has(callee.name) && runsAtModuleScope(node)) {
              context.report({ node, message: `Module-scope eager ${callee.name}() call; use a locale subscription in rendered code` });
            }
          },
        };
      },
    },
  },
};
