// Design-system lint rules for apps built on @mastra/playground-ui, as an oxlint JS plugin.
//
//   // oxlint.config.ts
//   import { recommended } from '@mastra/playground-ui/oxlint';
//   export default defineConfig({ extends: [recommended] });
//
// Rules (plugin name `playground-ui`):
//   playground-ui/icon-button-size   a <Button> holding only an icon uses an `icon-*` size
//   playground-ui/button-icon-prop   an icon beside a <Button>'s label is its `icon` / `iconEnd`, not a child
//   playground-ui/icon-size-from-parent  an icon takes its size from its parent, an <Icon size> or size-icon-*
//   playground-ui/button-loading     a <Button> shows loading through `loading`, not a Spinner or spinning icon inside
//   playground-ui/text-role          typography comes from a DS text role, not Tailwind's text-sm / text-[13px]
//   playground-ui/txt-tone           ink on <Txt> is its `tone` prop, not a text-* colour class
//   playground-ui/font-mono          mono comes from <Txt font="mono">, <InlineCode> or <CodeBlock>
//   playground-ui/no-barrel-imports  import from an exact @mastra/playground-ui subpath, not a broad barrel
//   playground-ui/placeholder-text   placeholders use sentence case and no trailing ellipsis ("Search agents")
//   playground-ui/no-text-separators      metadata uses separate elements and a gap, not · — | • between fields
//   playground-ui/no-text-layout-spacing  layout comes from a gap, not repeated spaces or NBSPs in copy
//   playground-ui/no-page-width      a page takes its width from PageLayout, not a centred max-w-* column
//   playground-ui/page-layout-props  every PageLayout names a variant and passes only the props that variant takes
//   playground-ui/no-page-spacing    a page adds no padding around PageLayout's body; sections stack with gap-6
//   playground-ui/date-locale        dates and times follow the browser's locale and clock, not a pinned one
//   playground-ui/spacing-scale      padding, margin and gap step along the spacing ladder (gap-4, not gap-5 or p-[13px])
//   playground-ui/no-ds-class-override  a design system component's className only places it; its look comes from its props
//   playground-ui/disclosure-chevron a chevron that moves as its trigger opens is <DisclosureChevron>, not a hand-rotated icon
//   playground-ui/notice-action      a <Notice>'s buttons go in its `action` prop, not its children

import { fileURLToPath } from 'node:url';
import { noTextLayoutSpacing, noTextSeparators } from './copy-rules.js';
import { spacingScale } from './spacing-scale.js';

export { spacingScale };

// Each option is { selector, message }: report every node an esquery selector matches.
function selectorRule(selectors) {
  return context => {
    const handlers = {};
    for (const { selector, message } of selectors(context.options[0] ?? {})) {
      const previous = handlers[selector];
      handlers[selector] = node => {
        previous?.(node);
        context.report({ node, message });
      };
    }
    return handlers;
  };
}

// A class string is a string literal or a static part of a template literal.
const CLASS_NODES = [
  ['Literal', 'value'],
  ['TemplateElement', 'value.raw'],
];
const classStrings = pattern => CLASS_NODES.map(([node, prop]) => `${node}[${prop}=/${pattern}/]`);

// `>` to the attribute: a descendant match would also flag a coloured child rendered inside a `<Txt>`.
const txtClassStrings = pattern =>
  classStrings(pattern).map(node => `JSXOpeningElement[name.name='Txt'] > JSXAttribute[name.name='className'] ${node}`);

// --- icon-button-size ----------------------------------------------------------------------------------
// A text size (`sm`, `md`, `lg`, or none) pads the button for a label, so an icon on its own renders as a
// pill. `icon-sm|md|lg` is the same height as a square, which the design system rounds into a circle.
// Only literal sizes are checked: a forwarded `size={size}` is the wrapping component's call to make.
// Options: { components: ['Button'] }, the component names to check.

// An icon is a component imported from an icon module (lucide-react, an `icons/` folder), one named
// `*Icon` (`Icon`, `XIcon`, `TraceIcon`), or a spinner. Anything else may render text, like a badge.
const iconModulePattern = /^lucide-react$|\/icons?(\/|$)/;

function isIconName(name, iconImports) {
  return iconImports.has(name) || /Icon$/.test(name) || name === 'Spinner';
}

function isIconElement(node, iconImports) {
  if (node.type !== 'JSXElement') return false;
  const { name } = node.openingElement;
  return name.type === 'JSXIdentifier' && isIconName(name.name, iconImports);
}

function isIconExpression(node, iconImports) {
  if (node.type === 'JSXElement') return isIconElement(node, iconImports);
  if (node.type === 'ConditionalExpression')
    return isIconExpression(node.consequent, iconImports) && isIconExpression(node.alternate, iconImports);
  if (node.type === 'LogicalExpression' && node.operator === '&&') return isIconExpression(node.right, iconImports);
  return false;
}

function hasOnlyIconChildren(children, iconImports) {
  const content = children.filter(child => !(child.type === 'JSXText' && !child.value.trim()));
  return (
    content.length > 0 &&
    content.every(child =>
      child.type === 'JSXExpressionContainer'
        ? isIconExpression(child.expression, iconImports)
        : isIconElement(child, iconImports),
    )
  );
}

function literalAttribute(value) {
  if (value?.type === 'Literal') return value.value;
  if (value?.type === 'JSXExpressionContainer' && value.expression.type === 'Literal') return value.expression.value;
  return undefined;
}

function iconButtonSize(context) {
  const { components = ['Button'] } = context.options[0] ?? {};
  const names = new Set(components);
  const iconImports = new Set();
  return {
    ImportDeclaration(node) {
      if (!iconModulePattern.test(node.source.value)) return;
      for (const specifier of node.specifiers) iconImports.add(specifier.local.name);
    },
    JSXElement(node) {
      const { openingElement } = node;
      if (openingElement.name.type !== 'JSXIdentifier' || !names.has(openingElement.name.name)) return;
      const attributes = new Map();
      for (const attribute of openingElement.attributes) {
        // A spread may carry the size; leave those to the component that builds the props.
        if (attribute.type === 'JSXSpreadAttribute') return;
        attributes.set(attribute.name.name, attribute.value);
      }
      if (attributes.has('icon') || attributes.has('iconEnd')) return;
      if (literalAttribute(attributes.get('variant')) === 'link') return;
      if (attributes.has('size') && literalAttribute(attributes.get('size')) === undefined) return;
      const size = literalAttribute(attributes.get('size')) ?? 'md';
      if (typeof size !== 'string' || size.startsWith('icon-')) return;
      if (!hasOnlyIconChildren(node.children, iconImports)) return;
      context.report({
        node: openingElement,
        message: `This ${openingElement.name.name} holds only an icon: use size="icon-${size}" so it renders as a circle, not a pill.`,
      });
    },
  };
}

// --- button-icon-prop ----------------------------------------------------------------------------------
// An icon beside a button's label goes through `icon` (before the label) or `iconEnd` (after it). The slot
// sizes and spaces it, and the button knows which child is its icon. An icon between two parts of a label
// stays a child, and so does anything that isn't an icon: an avatar, a badge, a key hint.
// Options: { components: { Button: ['icon', 'iconEnd'] } }, the components to check and the props each takes.
const BUTTON_ICON_PROPS = {
  Button: ['icon', 'iconEnd'],
  DialogAction: ['icon', 'iconEnd'],
  'Notice.Button': ['icon'],
  'JSONSchemaForm.AddField': ['icon', 'iconEnd'],
};

const jsxName = name =>
  name.type === 'JSXMemberExpression' ? `${jsxName(name.object)}.${name.property.name}` : (name.name ?? '');

const isBlank = node =>
  (node.type === 'JSXText' && !node.value.trim()) ||
  (node.type === 'JSXExpressionContainer' && node.expression.type === 'JSXEmptyExpression') ||
  (node.type === 'JSXExpressionContainer' &&
    node.expression.type === 'Literal' &&
    typeof node.expression.value === 'string' &&
    !node.expression.value.trim());

const isNothing = node =>
  (node.type === 'Literal' && (node.value === null || node.value === false || node.value === '')) ||
  (node.type === 'Identifier' && node.name === 'undefined');

// What a child can turn into: the branches of a condition, without the ones that render nothing.
function branches(node) {
  switch (node.type) {
    case 'JSXExpressionContainer':
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'ParenthesizedExpression':
      return branches(node.expression);
    case 'ConditionalExpression':
      return [...branches(node.consequent), ...branches(node.alternate)];
    case 'LogicalExpression':
      return node.operator === '&&' ? branches(node.right) : [...branches(node.left), ...branches(node.right)];
    default:
      return isNothing(node) ? [] : [node];
  }
}

const contentOf = node => node.children.filter(child => !isBlank(child) && branches(child).length > 0);

// `<Icon>` and a bare `<span>` around an icon are the icon.
function isIcon(node, iconImports) {
  switch (node.type) {
    case 'JSXElement': {
      const name = jsxName(node.openingElement.name);
      if (name === 'svg' || isIconName(name, iconImports) || /(^|\.)icon$/i.test(name)) return true;
      const content = contentOf(node);
      return name === 'span' && content.length > 0 && content.every(child => isIconChild(child, iconImports));
    }
    case 'JSXFragment': {
      const content = contentOf(node);
      return content.length > 0 && content.every(child => isIconChild(child, iconImports));
    }
    case 'Identifier':
      return /^icon$|Icon$/.test(node.name);
    case 'MemberExpression':
      return !node.computed && /^icon$|Icon$/.test(node.property.name);
    case 'ChainExpression':
      return isIcon(node.expression, iconImports);
    default:
      return false;
  }
}

function isIconChild(child, iconImports) {
  const options = branches(child);
  return options.length > 0 && options.every(option => isIcon(option, iconImports));
}

// The icons at one end of a label, looking inside fragments and the branches of a condition.
function iconsAtEdge(content, side, iconImports) {
  if (content.length === 0 || content.every(child => isIconChild(child, iconImports))) return [];
  const edge = side === 'icon' ? content[0] : content.at(-1);
  if (isIconChild(edge, iconImports)) return [edge];
  return branches(edge).flatMap(option =>
    option.type === 'JSXFragment' ? iconsAtEdge(contentOf(option), side, iconImports) : [],
  );
}

// Every value the attribute can take is a literal text size (`size={compact ? 'sm' : 'md'}` counts).
const isTextSize = value =>
  value !== null &&
  (value.type === 'Literal' ? [value] : branches(value)).every(
    option => option.type === 'Literal' && typeof option.value === 'string' && !option.value.startsWith('icon-'),
  );

const setsSize = attribute => attribute.type === 'JSXSpreadAttribute' || attribute.name.name === 'size';

function buttonIconProp(context) {
  const { components = BUTTON_ICON_PROPS } = context.options[0] ?? {};
  const iconImports = new Set();
  return {
    ImportDeclaration(node) {
      if (!iconModulePattern.test(node.source.value)) return;
      for (const specifier of node.specifiers) iconImports.add(specifier.local.name);
    },
    JSXElement(node) {
      const { openingElement } = node;
      const name = jsxName(openingElement.name);
      if (!Object.hasOwn(components, name)) return;
      const attributes = new Map();
      for (const attribute of openingElement.attributes)
        if (attribute.type === 'JSXAttribute') attributes.set(attribute.name.name, attribute.value);
      // An icon size ignores the props: its child is the glyph. A forwarded or spread size may be one.
      if (attributes.has('size') && !isTextSize(attributes.get('size'))) return;
      if (openingElement.attributes.findLast(setsSize)?.type === 'JSXSpreadAttribute') return;
      const content = contentOf(node);
      for (const prop of components[name]) {
        if (attributes.has(prop)) continue;
        for (const icon of iconsAtEdge(content, prop, iconImports)) {
          // A loader belongs to `loading`, not to `icon`: button-loading reports it.
          if (loadersIn(context.sourceCode, icon).length > 0) continue;
          context.report({
            node: icon,
            message: `Pass this icon through <${name}>'s \`${prop}\` prop, not as a child beside the label.`,
          });
        }
      }
    },
  };
}

// The `const` declarator a name refers to, or undefined for a prop, a `let` or a destructured value.
function constDeclarator(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (!variable) continue;
    const declarator = variable.defs.length === 1 ? variable.defs[0].node : undefined;
    const isConst = declarator?.type === 'VariableDeclarator' && declarator.parent.kind === 'const';
    return isConst && declarator.id.type === 'Identifier' && declarator.init ? declarator : undefined;
  }
  return undefined;
}

// What `const name = …` holds. A constant that refers back to itself through other constants
// (`const glyph = on ? <Icon /> : false && glyph`) stays unknown, so walking it ends.
function constantInit(sourceCode, identifier) {
  const declarator = constDeclarator(sourceCode, identifier);
  return declarator && !refersBack(sourceCode, declarator.init, [declarator]) ? declarator.init : undefined;
}

function refersBack(sourceCode, node, path) {
  if (!node || typeof node.type !== 'string') return false;
  if (node.type === 'Identifier') {
    const declarator = constDeclarator(sourceCode, node);
    if (!declarator) return false;
    return path.includes(declarator) || refersBack(sourceCode, declarator.init, [...path, declarator]);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || !value || typeof value !== 'object') continue;
    // A member's property and an object's key are names, not references.
    if (
      !node.computed &&
      ((node.type === 'MemberExpression' && key === 'property') || (node.type === 'Property' && key === 'key'))
    )
      continue;
    for (const child of Array.isArray(value) ? value : [value]) if (refersBack(sourceCode, child, path)) return true;
  }
  return false;
}

// --- button-loading ------------------------------------------------------------------------------------
// A button shows that its action is running through its `loading` prop, not a loader of its own: a `Spinner` or
// a spinning icon in its children or its `icon` / `iconEnd`, under any wrapper, condition or `const`. What the
// label says while it loads is the call site's choice.
// Options: { components: ['Button'] }, the component names to check.
const LOADING_BUTTONS = [...Object.keys(BUTTON_ICON_PROPS), 'AlertDialog.Action'];

function attributesOf(element) {
  const attributes = new Map();
  for (const attribute of element.openingElement.attributes)
    if (attribute.type === 'JSXAttribute') attributes.set(jsxName(attribute.name), attribute);
  return attributes;
}

// A `Spinner`, or any glyph that spins: its `spin` prop (unless written `spin={false}`), or its class, or a `const`
// holding it, has `animate-spin`.
function isLoader(sourceCode, node) {
  if (node.type !== 'JSXElement') return false;
  if (jsxName(node.openingElement.name) === 'Spinner') return true;
  const attributes = attributesOf(node);
  const spin = attributes.get('spin');
  if (spin && !(spin.value?.type === 'JSXExpressionContainer' && spin.value.expression.value === false)) return true;
  const className = attributes.get('className')?.value;
  const resolve = identifier => constantInit(sourceCode, identifier);
  return classValues(className, resolve).some(value => /(^|[\s:])animate-spin(\s|$)/.test(value));
}

// What a node renders: an element's children (its `children` prop too, not other props such as `render`), the
// results of its conditions, what a `const` holds.
function renderedParts(sourceCode, node) {
  switch (node.type) {
    case 'JSXExpressionContainer':
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'ParenthesizedExpression':
      return [node.expression];
    case 'JSXElement': {
      const childrenProp = attributesOf(node).get('children')?.value;
      return childrenProp ? [...node.children, childrenProp] : node.children;
    }
    case 'JSXFragment':
      return node.children;
    case 'ArrayExpression':
      return node.elements.filter(Boolean);
    case 'ConditionalExpression':
      return [node.consequent, node.alternate];
    case 'LogicalExpression':
      return node.operator === '&&' ? [node.right] : [node.left, node.right];
    case 'Identifier': {
      const value = constantInit(sourceCode, node);
      return value ? [value] : [];
    }
    default:
      return [];
  }
}

// The loaders a node renders, each reported where the button uses it: a `const spinner = <Spinner />` shared by
// several buttons is reported (and can be disabled) at each use, not where it's declared.
function loadersIn(sourceCode, node, at) {
  if (isLoader(sourceCode, node)) return [at ?? node];
  const place = at ?? (node.type === 'Identifier' ? node : undefined);
  return renderedParts(sourceCode, node).flatMap(part => loadersIn(sourceCode, part, place));
}

function buttonLoading(context) {
  const { components = LOADING_BUTTONS } = context.options[0] ?? {};
  const names = new Set(components);
  const { sourceCode } = context;

  return {
    JSXElement(node) {
      const name = jsxName(node.openingElement.name);
      if (!names.has(name)) return;
      const attributes = attributesOf(node);
      const content = [...node.children, ...['children', 'icon', 'iconEnd'].map(prop => attributes.get(prop)?.value)];
      for (const loader of new Set(content.filter(Boolean).flatMap(part => loadersIn(sourceCode, part))))
        context.report({
          node: loader,
          message: `Show loading with <${name}>'s \`loading\` prop, not a loader inside it.`,
        });
    },
  };
}

const ICON_SIZE_CLASS = /(^|\s|:)(size|h|w)-(?!(icon-(xs|sm|md|lg)|full|auto|\[[\d.]+em\])(\s|$))\S+/;
const ICON_SIZE_MESSAGE =
  'Size an icon from its parent component or an <Icon size> wrapper, or with a size-icon-* class, not a size of its own.';

function classValues(node, resolve) {
  if (!node) return [];
  const next = child => classValues(child, resolve);
  switch (node.type) {
    case 'Identifier':
      return resolve ? next(resolve(node)) : [];
    case 'Literal':
      return [String(node.value)];
    case 'TemplateLiteral':
      return [...node.quasis.map(quasi => quasi.value.raw), ...node.expressions.flatMap(next)];
    case 'JSXExpressionContainer':
      return next(node.expression);
    case 'CallExpression':
      return node.arguments.flatMap(next);
    case 'ArrayExpression':
      return node.elements.flatMap(next);
    case 'ObjectExpression':
      // A key is a class name, not a variable: only a computed key is read through `resolve`.
      return node.properties.flatMap(property =>
        property.type === 'Property' ? classValues(property.key, property.computed ? resolve : undefined) : [],
      );
    case 'ConditionalExpression':
      return [...next(node.consequent), ...next(node.alternate)];
    case 'LogicalExpression':
      return [...next(node.left), ...next(node.right)];
    default:
      return [];
  }
}

function iconSizeFromParent(context) {
  const iconImports = new Set();
  return {
    ImportDeclaration(node) {
      if (!iconModulePattern.test(node.source.value)) return;
      for (const specifier of node.specifiers)
        if (specifier.local.name !== 'Icon') iconImports.add(specifier.local.name);
    },
    JSXOpeningElement(node) {
      if (node.name.type !== 'JSXIdentifier' || !iconImports.has(node.name.name)) return;
      for (const attribute of node.attributes) {
        if (attribute.type !== 'JSXAttribute' || attribute.name.type !== 'JSXIdentifier') continue;
        const name = attribute.name.name;
        const sized =
          (['size', 'width', 'height'].includes(name) && literalAttribute(attribute.value) !== undefined) ||
          (name === 'className' && classValues(attribute.value).some(value => ICON_SIZE_CLASS.test(value)));
        if (sized) context.report({ node: attribute, message: ICON_SIZE_MESSAGE });
      }
    },
  };
}

// --- disclosure-chevron --------------------------------------------------------------------------------
// The chevron in an expandable trigger is <DisclosureChevron>: it follows its trigger's `aria-expanded` (or an
// `open` prop) and moves the same way everywhere. Reported, when the state it follows is an open/expanded one:
//   a chevron rotated by state   className={cn(open && 'rotate-180')}, group-data-[panel-open]:rotate-90
//   a chevron swapped by state   {expanded ? <ChevronDown /> : <ChevronRight />}, const Icon = open ? A : B
// A rotation or swap on any other state (a sort direction, hover, a static `rotate-180`) is left alone.
const CHEVRON_NAME = /Chevron|^Caret(Up|Down|Left|Right)/;
const isChevronName = name => CHEVRON_NAME.test(name) && !/^DisclosureChevron$/.test(name);
// The state a disclosure follows: `open`, `expanded`, `collapsed`, `showDetails`, data-[state=open], aria-expanded.
const DISCLOSURE_STATE = /open|close|expand|collaps|show|visible/i;
// A sort direction turns a chevron too, but that chevron isn't a disclosure: `sorted === 'desc'`, aria-[sort=…].
// Only a sort direction: `isSortMenuOpen` or `descriptionOpen` is still a disclosure.
const SORT_STATE =
  /\b(asc|desc|ascending|descending)\b|sort(ed)?(Dir|Direction|Order)|\bis(Asc|Desc)(ending)?\b|\[sort[=\]]|sort-(asc|desc)/i;
const isDisclosureState = text => DISCLOSURE_STATE.test(text) && !SORT_STATE.test(text);
const ROTATION = /(^|:)-?rotate-|rotate\(|^rotate$/;
const DISCLOSURE_CHEVRON_MESSAGE =
  'Use <DisclosureChevron> from @mastra/playground-ui/components/DisclosureChevron for a chevron that moves as its trigger opens, not a chevron rotated or swapped by hand. It follows the trigger\'s aria-expanded on its own (or pass `open`); direction="right" for one that turns 90°.';

function disclosureChevron(context) {
  const { sourceCode } = context;
  const textOf = node => sourceCode.getText(node);
  const report = node => context.report({ node, message: DISCLOSURE_CHEVRON_MESSAGE });

  // Every static class (or style value) in an attribute, with the conditions that switch it on.
  function staticParts(node, conditions = [], out = []) {
    if (!node) return out;
    const next = (child, test, positive = true) =>
      staticParts(child, test === undefined ? conditions : [...conditions, { test, positive }], out);
    switch (node.type) {
      case 'Literal':
        if (typeof node.value === 'string') out.push({ text: node.value, conditions });
        break;
      case 'TemplateLiteral':
        for (const quasi of node.quasis) out.push({ text: quasi.value.raw, conditions });
        node.expressions.forEach(expression => next(expression));
        break;
      case 'JSXExpressionContainer':
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSNonNullExpression':
        next(node.expression);
        break;
      case 'CallExpression':
        node.arguments.forEach(argument => next(argument));
        break;
      case 'ArrayExpression':
        node.elements.forEach(element => element && next(element));
        break;
      case 'ObjectExpression':
        for (const property of node.properties) {
          if (property.type !== 'Property') continue;
          // clsx's `{ 'rotate-180': open }`, or a style's `transform: open ? … : …`.
          if (property.key.type === 'Literal') next(property.key, textOf(property.value));
          // A style's `rotate: open ? '90deg' : '0deg'` rotates by its value alone.
          const key = property.key.type === 'Identifier' ? property.key.name : property.key.value;
          if (!property.computed && key === 'rotate') {
            const start = out.length;
            next(property.value);
            for (const part of out.slice(start)) part.text = part.text.trim() ? `rotate(${part.text.trim()})` : '';
          } else next(property.value);
        }
        break;
      case 'ConditionalExpression':
        next(node.consequent, textOf(node.test));
        next(node.alternate, textOf(node.test), false);
        break;
      case 'LogicalExpression':
        // `open && sorted && 'rotate-180'`: each side of the chain is its own condition.
        if (node.operator === '&&') {
          const sides = [];
          for (let left = node.left; ; left = left.left) {
            if (left.type === 'LogicalExpression' && left.operator === '&&') sides.push(left.right);
            else {
              sides.push(left);
              break;
            }
          }
          staticParts(node.right, [...conditions, ...sides.map(side => ({ test: textOf(side), positive: true }))], out);
        } else [node.left, node.right].forEach(side => next(side));
        break;
    }
    return out;
  }

  // A rotation switched on by an open state: by a condition on it, or by a variant such as `group-aria-expanded:`.
  // A rotation that shows on both sides of a condition (`open ? 'rotate-90 a' : 'rotate-90 b'`) doesn't follow it.
  function rotatesWithState(value) {
    const parts = staticParts(value).map(({ text, conditions }) => ({
      tokens: text.split(/\s+/).filter(token => ROTATION.test(token)),
      conditions,
    }));
    // Another occurrence keeps the rotation when the condition flips only if it needs nothing else: no
    // condition, or only the other side of this one. `selected && 'rotate-90'` doesn't.
    // Conditions both occurrences share (`selected && (open ? 'rotate-90 a' : 'rotate-90 b')`) don't count.
    const same = (a, b) => a.test === b.test && a.positive === b.positive;
    const showsWithout = (token, { test, positive }, around) =>
      parts.some(
        part =>
          part.tokens.includes(token) &&
          part.conditions.every(
            condition =>
              (condition.test === test && condition.positive !== positive) ||
              around.some(other => same(other, condition) && other.test !== test),
          ),
      );
    return parts.some(({ tokens, conditions }) =>
      tokens.some(token => {
        const variants = token.includes(':') ? token.slice(0, token.lastIndexOf(':')) : '';
        // A disclosure variant (`group-aria-expanded:`) says what it follows, whatever condition adds the class.
        if (isDisclosureState(variants)) return true;
        if (SORT_STATE.test(variants) || conditions.some(condition => SORT_STATE.test(condition.test))) return false;
        return conditions.some(
          condition => isDisclosureState(condition.test) && !showsWithout(token, condition, conditions),
        );
      }),
    );
  }

  const chevronName = node => {
    const value = node.type === 'JSXElement' ? node.openingElement.name : node;
    const name = value.type === 'JSXIdentifier' || value.type === 'Identifier' ? value.name : '';
    return isChevronName(name) ? name : undefined;
  };
  const unwrap = node =>
    ['ParenthesizedExpression', 'TSAsExpression', 'TSNonNullExpression'].includes(node.type)
      ? unwrap(node.expression)
      : node;

  return {
    JSXOpeningElement(node) {
      if (node.name.type !== 'JSXIdentifier' || !isChevronName(node.name.name)) return;
      for (const attribute of node.attributes) {
        if (attribute.type !== 'JSXAttribute' || !['className', 'style'].includes(attribute.name.name)) continue;
        if (rotatesWithState(attribute.value)) report(attribute);
      }
    },
    ConditionalExpression(node) {
      const [a, b] = [chevronName(unwrap(node.consequent)), chevronName(unwrap(node.alternate))];
      // Left and right point at previous and next, not at a disclosure.
      const directions = [a, b]
        .map(name => /Left|Right|Up|Top|Down/.exec(name ?? '')?.[0])
        .sort()
        .join();
      if (a && b && a !== b && directions !== 'Left,Right' && isDisclosureState(textOf(node.test))) report(node);
    },
  };
}

// --- text-role -----------------------------------------------------------------------------------------
// Typography must come from a DS text role (text-title, text-body, text-label…, or <Txt>). Tailwind's own
// sizes stay defined as a safety net only; the roles live in playground-ui's theme/typography.css.
const TEXT_ROLE_PATTERN = '(^|\\s|:)text-(xs|sm|base|lg|xl|\\dxl)(\\s|$)|text-\\[\\d[^\\]]*(px|rem)\\]';
const TEXT_ROLE_MESSAGE = 'Use a DS text role (text-title / text-body / text-label / text-caption…). See Txt.';
const textRole = selectorRule(() =>
  classStrings(TEXT_ROLE_PATTERN).map(selector => ({ selector, message: TEXT_ROLE_MESSAGE })),
);

// --- txt-tone ------------------------------------------------------------------------------------------
// Ink on a `<Txt>` is the `tone` prop, not a class: three named tones against any colour Tailwind can
// spell, and omitting tone inherits rather than restating ink. Anchored at class boundaries: a variant or
// an alpha (`hover:text-foreground`, `text-foreground/70`) is something `tone` cannot express, so it stays
// a class.
const TXT_TONE_PATTERN = '(^|\\s)text-(foreground|muted-foreground|placeholder)(?=\\s|$)';
const TXT_TONE_MESSAGE =
  'Set ink on <Txt> with its tone prop (ink, muted, faint, destructive, warning, success, info), not a text-* colour class.';
const txtTone = selectorRule(() =>
  txtClassStrings(TXT_TONE_PATTERN).map(selector => ({ selector, message: TXT_TONE_MESSAGE })),
);

// --- font-mono -----------------------------------------------------------------------------------------
// By default only `<Txt className>` is checked: native inputs and compound controls keep their className
// escape hatch, and only Txt has a `font` prop. Options:
//   anywhere: true   check every class string instead
//   allowIn: [...]   with `anywhere`, component names whose className may still set font-mono (e.g. 'Input')
const FONT_MONO_PATTERN = '(^|\\s|:|!)font-mono(?=!|\\s|$)';
const FONT_MONO_MESSAGE =
  'Mono comes from the design system: <Txt font="mono"> for identifiers, timestamps, and durations, <InlineCode> or <CodeBlock> for code, tabular-nums for numbers.';
const fontMono = selectorRule(({ anywhere = false, allowIn = [] }) => {
  if (!anywhere) return txtClassStrings(FONT_MONO_PATTERN).map(selector => ({ selector, message: FONT_MONO_MESSAGE }));
  const allowed = `^(${allowIn.join('|')})$`;
  return CLASS_NODES.map(([node, prop]) => {
    const selector = `${node}[${prop}=/${FONT_MONO_PATTERN}/]`;
    return {
      selector: allowIn.length ? `${selector}:not(JSXOpeningElement[name.name=/${allowed}/] ${node})` : selector,
      message: FONT_MONO_MESSAGE,
    };
  });
});

// --- no-barrel-imports ---------------------------------------------------------------------------------
// The root and the components / hooks / utils barrels pull in far more than the one export you need.
// Covers imports, re-exports, and the module argument of vi.mock() / vi.importActual().
const BARREL_SOURCES = [
  '@mastra/playground-ui',
  '@mastra/playground-ui/components',
  '@mastra/playground-ui/hooks',
  '@mastra/playground-ui/utils',
];
const BARREL_MESSAGE = 'Import from an exact @mastra/playground-ui subpath instead of a broad barrel.';
const noBarrelImports = selectorRule(() =>
  BARREL_SOURCES.flatMap(source => [
    `ImportDeclaration[source.value="${source}"]`,
    `ExportNamedDeclaration[source.value="${source}"]`,
    `ExportAllDeclaration[source.value="${source}"]`,
    `CallExpression[callee.object.name="vi"][callee.property.name="mock"] > Literal[value="${source}"]:first-child`,
    `CallExpression[callee.object.name="vi"][callee.property.name="importActual"] > Literal[value="${source}"]:first-child`,
  ]).map(selector => ({ selector, message: BARREL_MESSAGE })),
);

// --- placeholder-text ----------------------------------------------------------------------------------
// Placeholders read like the system search field on macOS and iOS: "Search agents", "Search by name". No
// trailing ellipsis (`…` or `...`): the dimmed text already says the field is empty. Placeholders that give
// an instruction (start with Search, Filter, Select…) also use sentence case. Example values ("My Agent",
// "e.g. Production alerts") keep their capitals.
// Checks string `placeholder` / `*Placeholder` values in JSX attributes, object properties, default
// parameters and variables, including each branch of a ternary. Strings built at runtime are only partly seen.
// Options: { properNouns?: string[] } words that stay capitalized after the first, added to the defaults.
const PLACEHOLDER_NAME = /^placeholder$|Placeholder$/;
const INSTRUCTION_VERBS =
  /^(Search|Filter|Find|Select|Choose|Pick|Enter|Type|Paste|Add|Write|Describe|Leave|Ask|Send|Name)\b/;
const PLACEHOLDER_PROPER_NOUNS = [
  'Mastra Code',
  'Mastra',
  'Studio',
  'Factory',
  'Factories',
  'MastraCode',
  'GitHub',
  'GitLab',
  'Google',
  'Slack',
  'Linear',
  'Vercel',
  'Stripe',
];

// The string values a placeholder expression can take: literals, static template parts, ternary branches.
function placeholderStrings(node) {
  if (!node) return [];
  if (node.type === 'JSXExpressionContainer') return placeholderStrings(node.expression);
  if (node.type === 'Literal' && typeof node.value === 'string') return [{ node, head: node.value, tail: node.value }];
  if (node.type === 'TemplateLiteral') {
    const { quasis } = node;
    return [{ node, head: quasis[0].value.cooked, tail: quasis[quasis.length - 1].value.cooked }];
  }
  if (node.type === 'ConditionalExpression')
    return [...placeholderStrings(node.consequent), ...placeholderStrings(node.alternate)];
  if (node.type === 'LogicalExpression') return placeholderStrings(node.right);
  return [];
}

function placeholderText(context) {
  const nouns = [...PLACEHOLDER_PROPER_NOUNS, ...(context.options[0]?.properNouns ?? [])];
  const properNouns = new RegExp(`\\b(?:${nouns.sort((a, b) => b.length - a.length).join('|')})\\b`, 'g');
  // The first capitalized word that doesn't start a sentence and isn't (part of) a proper noun.
  const titleCaseWord = text => {
    let sentenceStart = true;
    for (const word of text.replace(properNouns, 'x').trim().split(/\s+/)) {
      if (!sentenceStart && /^[A-Z][a-z]/.test(word)) return word;
      sentenceStart = /[.!?:]$/.test(word);
    }
    return null;
  };
  const check = value => {
    for (const { node, head, tail } of placeholderStrings(value)) {
      // A progress state shown in the field ("Loading agents…") keeps its ellipsis.
      if (/(…|\.\.\.)\s*$/.test(tail) && !/^\s*\w+ing\b/.test(head)) {
        context.report({ node, message: 'Drop the trailing ellipsis from this placeholder ("Search agents").' });
      }
      if (!INSTRUCTION_VERBS.test(head)) continue;
      const word = titleCaseWord(head);
      if (word) {
        context.report({
          node,
          message: `Use sentence case in this placeholder: lowercase "${word.replace(/[^A-Za-z]+$/, '')}" unless it's a proper noun (add it to properNouns).`,
        });
      }
    }
  };
  const keyName = key => (key?.type === 'Identifier' ? key.name : key?.type === 'Literal' ? key.value : '');
  return {
    JSXAttribute(node) {
      if (node.name.type === 'JSXIdentifier' && PLACEHOLDER_NAME.test(node.name.name)) check(node.value);
    },
    Property(node) {
      if (PLACEHOLDER_NAME.test(keyName(node.key))) check(node.value);
    },
    AssignmentPattern(node) {
      if (node.left.type === 'Identifier' && PLACEHOLDER_NAME.test(node.left.name)) check(node.right);
    },
    VariableDeclarator(node) {
      if (node.id.type === 'Identifier' && PLACEHOLDER_NAME.test(node.id.name)) check(node.init);
    },
  };
}

// How to pick a PageLayout variant, shared by every message that sends someone to one.
const PICK_PAGE_VARIANT =
  'variant="form" for a create or edit form (title with a back link, or breadcrumbs in a multi-step create flow), variant="settings" for a settings page (breadcrumbs, title, sections), variant="page" for anything else, adding body="fixed" when its panels scroll on their own (chat, board, editor, graph).';

const PAGE_WIDTH_MESSAGE = `Let PageLayout set the page width instead of building a centred max-w-* column. Use ${PICK_PAGE_VARIANT}`;

const centredPageColumn = classStrings('^(?=[\\s\\S]*(^|\\s)mx-auto(\\s|$))(?=[\\s\\S]*(^|\\s)max-w-)');
const noPageWidth = selectorRule(() => centredPageColumn.map(selector => ({ selector, message: PAGE_WIDTH_MESSAGE })));

const PAGE_SPACING_MESSAGE = cls =>
  `Drop ${cls}: PageLayout puts 16px under the header and 48px at the end of the page. Stack the page's sections with gap-6 (or space-y-6) and nothing else.`;

const SPACING_UTILITY = /^-?(m|p)[xytrblse]?-/;
const COLUMN_GAP_UTILITY = /^(space-y|gap-y|gap)-(.+)$/;

const alternative = (literals = [], assumes = new Map()) => ({ literals, assumes });

function merge(a, b) {
  const assumes = new Map(a.assumes);
  for (const [test, value] of b.assumes) {
    if (assumes.has(test) && assumes.get(test) !== value) return null;
    assumes.set(test, value);
  }
  return alternative([...a.literals, ...b.literals], assumes);
}

const product = parts =>
  parts.reduce(
    (combos, options) => combos.flatMap(combo => options.map(option => merge(combo, option)).filter(Boolean)),
    [alternative()],
  );

const assuming = (options, test, value) =>
  options.map(option => merge(option, alternative([], new Map([[test, value]])))).filter(Boolean);

function classAlternatives(node, source) {
  if (!node) return [alternative()];
  const next = child => classAlternatives(child, source);
  if (node.type === 'Literal' && /^['"]/.test(node.raw)) return [alternative([{ node, text: node.value }])];
  if (node.type === 'TemplateLiteral')
    return product([
      [alternative(node.quasis.map(quasi => ({ node: quasi, text: quasi.value.raw })))],
      ...node.expressions.map(next),
    ]);
  if (node.type === 'JSXExpressionContainer' || node.type === 'ParenthesizedExpression') return next(node.expression);
  if (node.type === 'LogicalExpression') {
    if (node.operator !== '&&') return [...next(node.left), ...next(node.right)];
    const test = source.getText(node.left);
    return [...assuming([alternative()], test, false), ...assuming(next(node.right), test, true)];
  }
  if (node.type === 'ConditionalExpression') {
    const test = source.getText(node.test);
    return [...assuming(next(node.consequent), test, true), ...assuming(next(node.alternate), test, false)];
  }
  if (node.type === 'CallExpression') return product(node.arguments.map(next));
  if (node.type === 'ArrayExpression') return product(node.elements.map(next));
  return [alternative()];
}

function pageRoots(node, { throughFragments = true } = {}, roots = []) {
  if (!node) return roots;
  const next = child => pageRoots(child, { throughFragments }, roots);
  if (node.type === 'JSXElement') roots.push(node);
  else if (node.type === 'JSXFragment' && throughFragments) node.children.forEach(next);
  else if (node.type === 'JSXExpressionContainer' || node.type === 'ParenthesizedExpression') next(node.expression);
  else if (node.type === 'LogicalExpression') next(node.right);
  else if (node.type === 'ConditionalExpression') {
    next(node.consequent);
    next(node.alternate);
  }
  return roots;
}

function stacksColumn(classes) {
  if (classes.some(cls => cls.startsWith('space-y-') || cls.startsWith('gap-y-'))) return true;
  if (classes.includes('flex-col')) return true;
  return classes.includes('grid') && !classes.some(cls => cls.startsWith('grid-cols-') && cls !== 'grid-cols-1');
}

function noPageSpacing(context) {
  const check = (root, isBody) => {
    const attribute = root.openingElement.attributes.find(
      item => item.type === 'JSXAttribute' && item.name.name === 'className',
    );
    if (!attribute) return;
    const reported = new Map();
    for (const { literals } of classAlternatives(attribute.value, context.sourceCode)) {
      const classes = literals.flatMap(({ text }) => text.split(/\s+/)).map(cls => cls.split(':').pop());
      const column = stacksColumn(classes);
      for (const { node, text } of literals) {
        for (const raw of text.split(/\s+/).filter(Boolean)) {
          const cls = raw.split(':').pop();
          const gap = COLUMN_GAP_UTILITY.exec(cls);
          const spacing = SPACING_UTILITY.test(cls) && cls !== 'mx-auto';
          const offRhythmGap = isBody && gap && (gap[1] !== 'gap' || column) && gap[2] !== '6';
          const seen = reported.get(node) ?? new Set();
          if (!(spacing || offRhythmGap) || seen.has(raw)) continue;
          reported.set(node, seen.add(raw));
          context.report({ node, message: PAGE_SPACING_MESSAGE(raw) });
        }
      }
    }
  };
  return {
    JSXElement(node) {
      const { name } = node.openingElement;
      if (name.type !== 'JSXIdentifier' || name.name !== 'PageLayout') return;
      const attribute = attributeName =>
        node.openingElement.attributes.find(item => item.type === 'JSXAttribute' && item.name.name === attributeName);
      const fixedBody = literalAttribute(attribute('body')?.value) === 'fixed';
      if (!fixedBody) for (const child of node.children) for (const root of pageRoots(child)) check(root, true);
      for (const root of pageRoots(attribute('header')?.value, { throughFragments: false })) check(root, false);
    },
  };
}

const PAGE_LAYOUT = "JSXOpeningElement[name.name='PageLayout']";
// The variants PageLayout used to take, and what each became.
const REMOVED_PAGE_LAYOUT_VARIANTS = {
  container: `PageLayout has no container variant. Use ${PICK_PAGE_VARIANT}`,
  fit: 'PageLayout has no fit variant. Use variant="page" body="fixed": the page stays put and its panels scroll on their own.',
  narrow:
    'PageLayout has no narrow variant. Use variant="form" for a create or edit form (title with a back link, or breadcrumbs in a multi-step create flow) or variant="settings" for a settings page (breadcrumbs, title, sections). A list or dashboard takes variant="page".',
};
// Props a variant does not take. TypeScript rejects these too, but its union error does not say what to do instead.
const PROPS_OFF_VARIANT = [
  [
    'form',
    'headerActions|actionRow|header',
    'A form has no header actions or header: its way out is the back link (backHref, backLabel) or, in a multi-step create flow, breadcrumbs, and its title is `title`. If this is not a create or edit form, use variant="settings" or variant="page".',
  ],
  ['form', 'body', 'Only variant="page" takes body. A form is a 640px column that scrolls with the page.'],
  ['settings', 'body', 'Only variant="page" takes body. A settings page is a 640px column that scrolls with the page.'],
];
const pageLayoutProps = selectorRule(() => [
  {
    selector: `${PAGE_LAYOUT}:not(:has(> JSXAttribute[name.name='variant'], > JSXSpreadAttribute))`,
    message: `PageLayout needs a variant. Use ${PICK_PAGE_VARIANT}`,
  },
  ...Object.entries(REMOVED_PAGE_LAYOUT_VARIANTS).map(([value, message]) => ({
    selector: `${PAGE_LAYOUT} > JSXAttribute[name.name='variant'][value.value='${value}']`,
    message,
  })),
  ...PROPS_OFF_VARIANT.map(([variant, props, message]) => ({
    selector: `${PAGE_LAYOUT}:has(> JSXAttribute[name.name='variant'][value.value='${variant}']) > JSXAttribute[name.name=/^(${props})$/]`,
    message,
  })),
  {
    selector: `${PAGE_LAYOUT}:has(> JSXAttribute[name.name='variant'][value.value='form']):has(> JSXAttribute[name.name='breadcrumbs']) > JSXAttribute[name.name=/^(backHref|backLabel)$/]`,
    message:
      'A form shows one way back. Keep breadcrumbs for a multi-step create flow, or drop them and keep the back link (backHref, backLabel).',
  },
  { selector: `${PAGE_LAYOUT} > JSXAttribute[name.name='mask']`, message: 'PageLayout has no mask. Drop the prop.' },
]);

// --- date-locale ---------------------------------------------------------------------------------------
// Dates and times follow the browser: `Nov 3, 2:05 PM` in en-US, `3 Nov, 14:05` in en-GB. Reported:
//   a pinned locale      d.toLocaleTimeString('en-US'), new Intl.DateTimeFormat(['en-US'])
//   a forced clock       { hour: 'numeric', hour12: false }, { timeStyle: 'short', hourCycle: 'h23' }
//   a date-fns pattern   format(d, 'MMM d, h:mm a'), which is English in US order whatever the browser
// No locale, `undefined` and `[]` mean the browser's. A locale or pattern in a variable is the caller's call.
const DATE_LOCALE_MESSAGE =
  "Dates and times follow the browser's locale and clock. Use formatDate or formatClock from @mastra/playground-ui/utils/date-format, or Intl with an undefined locale and no hour12 or hourCycle.";
// Data, not text: ISO-like API values, and the `HH:mm` a native time input takes.
const DATA_DATE_PATTERN = /^(yyyy-MM(-dd(('T'| )HH:mm(:ss(\.SSS)?)?(XXX|'Z')?)?)?|HH:mm)$/;
const DATE_FNS_FORMATTERS = new Set(['format', 'formatDate']);
const DATE_OPTIONS = new Set(
  'weekday era year month day dayPeriod hour minute second fractionalSecondDigits dateStyle timeStyle'.split(' '),
);
const CLOCK_OPTIONS = new Set(['hour12', 'hourCycle']);

function dateLocale(context) {
  const report = node => context.report({ node, message: DATE_LOCALE_MESSAGE });
  const keyOf = key => (key?.type === 'Identifier' ? key.name : key?.type === 'Literal' ? key.value : undefined);
  const staticString = node => {
    if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
    return undefined;
  };
  const isPinned = node =>
    staticString(node) !== undefined ||
    (node?.type === 'ArrayExpression' && node.elements.some(element => staticString(element) !== undefined));
  const optionsIn = (object, keys) =>
    object?.type === 'ObjectExpression'
      ? object.properties.filter(
          ({ type, key, computed }) =>
            // `[hour12]: …` sets whatever option the variable names.
            type === 'Property' && !(computed && key.type === 'Identifier') && keys.has(keyOf(key)),
        )
      : [];
  // `{ year: 2026, hour: 14 }` is a date, not how to format one: only `fractionalSecondDigits` takes a number.
  const hasDateOptions = object =>
    optionsIn(object, DATE_OPTIONS).some(
      ({ key, value }) =>
        keyOf(key) === 'fractionalSecondDigits' || !(value.type === 'Literal' && typeof value.value === 'number'),
    );
  const forcedClocks = object => optionsIn(object, CLOCK_OPTIONS).filter(({ value }) => value.type === 'Literal');
  const isDateTimeFormat = callee =>
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    callee.object.name === 'Intl' &&
    keyOf(callee.property) === 'DateTimeFormat';
  const dateMethod = callee => {
    const method = callee.type === 'MemberExpression' ? keyOf(callee.property) : undefined;
    return ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'].includes(method) ? method : undefined;
  };
  // `toLocaleString` is on numbers too: a date is a `new Date()` receiver or date options.
  const formatsDate = (method, callee, options) =>
    method !== 'toLocaleString' ||
    hasDateOptions(options) ||
    forcedClocks(options).length > 0 ||
    (callee.object.type === 'NewExpression' && callee.object.callee.name === 'Date');

  // The date-fns import specifier a name refers to; a parameter or local of the same name shadows it.
  const dateFnsSpecifier = identifier => {
    let scope = context.sourceCode.getScope(identifier);
    while (scope && !scope.set.has(identifier.name)) scope = scope.upper;
    const definition = scope?.set.get(identifier.name)?.defs[0];
    const isDateFns =
      definition?.type === 'ImportBinding' && ['date-fns', 'date-fns/format'].includes(definition.parent.source.value);
    return isDateFns ? definition.node : undefined;
  };
  const isDateFnsFormatter = callee => {
    if (callee.type === 'Identifier') {
      const specifier = dateFnsSpecifier(callee);
      return specifier?.type === 'ImportSpecifier' && DATE_FNS_FORMATTERS.has(keyOf(specifier.imported));
    }
    return (
      callee.type === 'MemberExpression' &&
      callee.object.type === 'Identifier' &&
      DATE_FNS_FORMATTERS.has(keyOf(callee.property)) &&
      dateFnsSpecifier(callee.object)?.type === 'ImportNamespaceSpecifier'
    );
  };

  function checkCall(node) {
    const { callee } = node;
    const [first, second] = node.arguments;
    if (node.type === 'CallExpression' && isDateFnsFormatter(callee)) {
      const pattern = staticString(second);
      if (pattern !== undefined && !DATA_DATE_PATTERN.test(pattern)) report(second);
      return;
    }
    const method = node.type === 'CallExpression' ? dateMethod(callee) : undefined;
    if (!isDateTimeFormat(callee) && !(method && formatsDate(method, callee, second))) return;
    if (isPinned(first)) report(first);
    // With date options beside it, the clock is reported by ObjectExpression below.
    if (!hasDateOptions(second)) forcedClocks(second).forEach(report);
  }

  return {
    CallExpression: checkCall,
    NewExpression: checkCall,
    ObjectExpression(node) {
      if (hasDateOptions(node)) forcedClocks(node).forEach(report);
    },
  };
}

// --- spacing-scale -------------------------------------------------------------------------------------
// Padding, margin and gap step along one ladder. `--spacing` is a 4px multiplier, so Tailwind resolves any
// number (`gap-5`, `py-2.5`, `p-13`): sizes need that (`max-w-140`, `h-36`), rhythm does not. Two distances
// 4px apart read as a mistake rather than a choice, so the ladder leaves out the in-between rungs (10, 14, 20,
// 40px…) and each step is one the eye can tell from the next. Foundations / Shape draws this same list.
//
// Checked: p*, m* (negative too), gap, gap-x/y and space-x/y, in a className, in cn() / clsx() / cva()
// arguments, and in a variable named like a class list (`rowClass`, `itemClassName`, `panelStyles`). Copy
// that only mentions a utility (`note="use p-4"`) is not a class and is left alone.
// Allowed off the ladder: auto, a CSS variable (`p-(--gutter)`, `p-[var(--gutter)]`), calc(), and an em
// offset that aligns to the text beside it (`-mt-[.3em]`).
// Options: { scale: ['0', 'px', '0.5', …] }, the rungs to allow.

const SPACING_CLASS = /^(-?)(p[xytrblse]?|m[xytrblse]?|gap-[xy]|gap|space-[xy])-(.+)$/;
const CLASS_CALLEES = new Set(['cn', 'clsx', 'cva', 'cx', 'twMerge', 'twJoin', 'classNames']);
const CLASS_VARIABLE = /(class|classes|classname|style|styles)$/i;
// Calls that take a clsx object (`cn({ 'gap-4': enabled })`): its keys are classes and its values conditions.
// A `cva` config object is not one: its values are the class lists.
const CLASS_OBJECT_CALLEES = new Set(['cn', 'clsx', 'cx', 'classNames']);
const calleeName = call => (call.callee.type === 'Identifier' ? call.callee.name : call.callee.property?.name);
// Whether an object literal is a clsx class object: an argument of a class-merging call, directly or through an
// array, a ternary branch, or the value side of `&&`, `||` and `??` (`cn(active ? { 'gap-4': on } : {})`).
function isClassObject(object) {
  for (let child = object, parent = object.parent; parent; child = parent, parent = parent.parent) {
    switch (parent.type) {
      case 'ArrayExpression':
        continue;
      case 'ConditionalExpression':
        if (child === parent.test) return false;
        continue;
      case 'LogicalExpression':
        if (parent.operator === '&&' && child === parent.left) return false;
        continue;
      case 'CallExpression':
        return child !== parent.callee && CLASS_OBJECT_CALLEES.has(calleeName(parent));
      default:
        return false;
    }
  }
  return false;
}
const rungPx = rung => (rung === 'px' ? 1 : Number(rung) * 4);

// A string is a class list when it sits in a className, a class-merging call, or a class-list variable.
function isClassContext(node) {
  for (let child = node, current = node.parent; current; child = current, current = current.parent) {
    switch (current.type) {
      // A string the code tests never becomes a class: a comparison's operands (`preset === 'gap-5'`), a
      // ternary's test, the condition on the left of `&&`, a `case` label, the value of a clsx object's key.
      case 'Property':
        if (child === current.value && isClassObject(current.parent)) return false;
        break;
      case 'BinaryExpression':
        if (current.operator !== '+') return false;
        break;
      case 'LogicalExpression':
        if (current.operator === '&&' && child === current.left) return false;
        break;
      case 'ConditionalExpression':
      case 'SwitchCase':
        if (child === current.test) return false;
        break;
      case 'JSXAttribute':
        return current.name.type === 'JSXIdentifier' && /classname$/i.test(current.name.name);
      case 'JSXElement':
      case 'JSXFragment':
        return false;
      case 'CallExpression':
        if (CLASS_CALLEES.has(calleeName(current))) return true;
        break;
      case 'VariableDeclarator':
        return current.id.type === 'Identifier' && CLASS_VARIABLE.test(current.id.name);
    }
  }
  return false;
}

// The rung a value stands for (`5`, `[13px]` → 3.25, `[0.6rem]` → 2.4), or undefined when it is allowed.
// The pixels an arbitrary length adds up to, when it is made only of px, rem and `--spacing()` steps:
// `calc(--spacing(1.5)+--spacing(2))` is the 14px it stands for. Anything else (a token, a percentage) has no
// fixed length here.
function arbitraryLengthPx(inner) {
  if (!/px\b|rem\b|--spacing\(/.test(inner)) return undefined;
  const expression = inner
    .replace(/_/g, ' ')
    .replace(/calc\(/g, '(')
    .replace(/--spacing\(\s*(-?\d*\.?\d+)\s*\)/g, (_, steps) => `(${Number(steps) * 4})`)
    .replace(/(\d*\.?\d+)rem\b/g, (_, rem) => `(${Number(rem) * 16})`)
    .replace(/(\d*\.?\d+)px\b/g, '($1)');
  if (!/^[\d.\s()+\-*/]+$/.test(expression)) return undefined;
  try {
    const px = new Function(`return (${expression});`)();
    return Number.isFinite(px) ? px : undefined;
  } catch {
    return undefined;
  }
}

function offScaleRung(value, allowed) {
  if (allowed.has(value) || value === 'auto' || value.startsWith('(')) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  const arbitrary = /^\[(.*)\]$/.exec(value);
  if (!arbitrary) return undefined; // a named theme rung, such as p-control-md
  const inner = arbitrary[1];
  // Distances the ladder doesn't speak for: one derived from a token (a control's size, a line height), a device
  // inset, a copy of the parent's padding, an em offset that follows the type.
  if (inner === 'inherit' || /var\(|env\(|^-?\d*\.?\d+em$/.test(inner)) return undefined;
  const px = arbitraryLengthPx(inner);
  if (px !== undefined) return Math.abs(px) / 4;
  // A distance computed from the layout (a percentage, the viewport inside calc) has no rung.
  if (/^(calc|min|max|clamp)\(/.test(inner)) return undefined;
  return NaN;
}

function spacingMessage(raw, prefix, utility, rung, allowed) {
  const ladder = [...allowed].filter(step => step !== 'px').map(Number);
  const below = ladder.filter(step => step < rung).at(-1);
  const above = ladder.find(step => step > rung);
  const suggest = [below, above]
    .filter(step => step !== undefined)
    .map(step => `${prefix}${utility}-${step} (${rungPx(step)}px)`)
    .join(' or ');
  const scale = [...allowed].map(rungPx).join(', ');
  // A written-out length that lands on a rung (`p-[12px]`, a calc of steps) is that rung's utility.
  if (allowed.has(String(rung)))
    return `${raw} is a rung written out. Use ${prefix}${utility}-${rung} (${rungPx(rung)}px).`;
  return Number.isNaN(rung) || !suggest
    ? `${raw} is off the spacing scale (${scale}px). Use one of its rungs.`
    : `${raw} is off the spacing scale (${scale}px). Use ${suggest}.`;
}

function spacingScaleRule(context) {
  const allowed = new Set(context.options[0]?.scale ?? spacingScale);
  const check = (node, text) => {
    if (typeof text !== 'string' || !isClassContext(node)) return;
    const reported = new Set();
    for (const raw of text.split(/\s+/)) {
      const segments = raw.split(':');
      const bare = segments.pop().replace(/^!|!$/g, '');
      const match = SPACING_CLASS.exec(bare);
      if (!match || reported.has(raw)) continue;
      const [, sign, utility, value] = match;
      const rung = offScaleRung(value, allowed);
      if (rung === undefined) continue;
      reported.add(raw);
      const prefix = segments.map(segment => `${segment}:`).join('') + sign;
      context.report({ node, message: spacingMessage(raw, prefix, utility, rung, allowed) });
    }
  };
  return {
    Literal: node => check(node, node.value),
    TemplateElement: node => check(node, node.value.raw),
  };
}

// --- no-ds-class-override ------------------------------------------------------------------------------
// A design system component brings its own look. At a call site, its className only places it in the parent:
// width and height, flex and grid placement, margins, position, visibility. Anything else restyles it from the
// outside (colour, type, radius, border, shadow, padding, the gap and alignment of its children, how its text
// wraps), and the next call site looks different. Use the component's props and variants, or add one to the
// component. Checked on `className` and on any `*ClassName` prop of an element imported from the design system.
// The same goes around it: any other element may lay its children out (`*:col-start-1`, `[&>svg]:size-4`) but not
// restyle them (`[&_svg]:text-muted-foreground`, `[&_li]:my-0`), since a child that is a design system part takes
// its look from its props. `!` is reported everywhere: it wins over a component's own declaration instead of
// asking it for another.
// Options: { modules: ['^@mastra/playground-ui(/|$)', …] }, the import sources that count as the design system.
const DS_MODULES = ['^@mastra/playground-ui(/|$)', '^@/ds/', '(^|/)ds/(components|new|primitives|icons)(/|$)'];

// Where the element sits in its parent, and markers its children read. Everything else restyles it.
const PLACEMENT_CLASS = [
  /^-?m[xytrblse]?-/,
  /^(w|h|size|min-w|min-h|max-w|max-h)-/,
  /^(flex-1|flex-auto|flex-none|flex-initial|grow|grow-0|shrink|shrink-0)$/,
  /^basis-/,
  /^(self|justify-self|place-self)-/,
  /^order-/,
  // grid-column / grid-row on the item: `col-span-2`, `col-start-1`, `col-[1/-2]`, `row-3`.
  /^(col|row)-/,
  /^(static|fixed|absolute|relative|sticky)$/,
  /^-?(inset|inset-x|inset-y|top|right|bottom|left|start|end)-/,
  /^z-/,
  /^(hidden|block|inline-block|inline|contents|visible|invisible|sr-only|not-sr-only)$/,
  /^(pointer-events|select)-/,
  /^-?translate-/,
  /^aspect-/,
  // How a picture fills the box it's given: `object-cover`, `object-top`.
  /^object-/,
  /^(group|peer)(\/.+)?$/,
  /^@container(\/.+)?$/,
  // A custom property the component reads (`[--field-max-width:13.75rem]`) is the knob it exposes.
  /^\[--[\w-]+:.+\]$/,
];

// The variants of a class and its utility, split on the colons outside brackets.
function splitVariants(raw) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (char === '[' || char === '(') depth++;
    else if (char === ']' || char === ')') depth--;
    else if (char === ':' && depth === 0) {
      parts.push(raw.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(raw.slice(start));
  return { variants: parts.slice(0, -1), utility: parts.at(-1).replace(/^!|!$/g, '') };
}

// The parts a library draws (Recharts, React Flow, CodeMirror) take no props: a selector is the only way to them.
const THIRD_PARTY_PART = /\.(recharts-|react-flow__|cm-)/;

// A variant that reaches the component's children (`*:`, `**:`, `[&>svg]:`, `[&_p]:`) restyles its insides. One
// whose selector ends on the element itself (`[&+&]:`, a sibling of its own kind before it) doesn't.
const reachesInside = variant =>
  /^\*+$/.test(variant) ||
  (/^\[&.*[\s_>+~]/.test(variant) && !/[\s_>+~]&\]$/.test(variant) && !THIRD_PARTY_PART.test(variant));

function restylesComponent(raw) {
  const { variants, utility } = splitVariants(raw);
  if (variants.some(reachesInside)) return true;
  return !PLACEMENT_CLASS.some(pattern => pattern.test(utility));
}

// On an element of the call site's own, a class may lay out its children (`*:col-start-1`, `[&>svg]:size-4`) but
// not restyle them: that reaches into what a component draws, past its props.
function restylesChildren(raw) {
  const { variants, utility } = splitVariants(raw);
  return variants.some(reachesInside) && !PLACEMENT_CLASS.some(pattern => pattern.test(utility));
}

// `!` (`h-auto!`, `!my-0`) wins over the component's own declaration instead of asking it for another.
const isImportant = raw => /(^|:)!|!$/.test(raw);

// Class strings in an attribute value: literals and template parts, through cn()/clsx() calls, ternaries,
// `&&`, arrays and clsx object keys. A comparison's operands are values, not classes. A constant declared in the
// same file (`const ROW_CLASS = '…'`, `ROW_CLASSES.header`) is read through to its value, found through the
// reference's own scopes (`constantInit`), so a constant of the same name in another function is never read.
function attributeClassStrings(node, out = [], resolve = () => undefined, seen = new Set()) {
  if (!node) return out;
  const recurse = child => attributeClassStrings(child, out, resolve, seen);
  switch (node.type) {
    case 'Identifier': {
      const init = resolve(node);
      if (init && !seen.has(init)) {
        seen.add(init);
        recurse(init);
      }
      break;
    }
    case 'MemberExpression': {
      const init = node.object.type === 'Identifier' ? resolve(node.object) : undefined;
      const key = node.computed ? undefined : node.property.name;
      if (init?.type === 'ObjectExpression' && key) {
        const property = init.properties.find(
          entry => entry.type === 'Property' && (entry.key.name === key || entry.key.value === key),
        );
        if (property) recurse(property.value);
      }
      break;
    }
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      recurse(node.expression);
      break;
    case 'Literal':
      if (typeof node.value === 'string') out.push(node.value);
      break;
    case 'TemplateLiteral':
      node.quasis.forEach(quasi => out.push(quasi.value.cooked ?? quasi.value.raw));
      node.expressions.forEach(expression => recurse(expression));
      break;
    case 'JSXExpressionContainer':
      recurse(node.expression);
      break;
    case 'ConditionalExpression':
      recurse(node.consequent);
      recurse(node.alternate);
      break;
    case 'LogicalExpression':
      if (node.operator !== '&&') recurse(node.left);
      recurse(node.right);
      break;
    case 'CallExpression':
      // A local cva() or class helper (`rowClass({ dense })`) reads through to its definition.
      if (node.callee.type === 'Identifier') recurse(node.callee);
      node.arguments.forEach(argument => recurse(argument));
      break;
    case 'ArrayExpression':
      node.elements.forEach(element => recurse(element));
      break;
    case 'ObjectExpression':
      node.properties.forEach(property => {
        if (property.type === 'Property' && property.key.type === 'Literal') recurse(property.key);
      });
      break;
    case 'BinaryExpression':
      if (node.operator === '+') {
        recurse(node.left);
        recurse(node.right);
      }
      break;
  }
  return out;
}

function jsxRootName(name) {
  let current = name;
  while (current.type === 'JSXMemberExpression') current = current.object;
  return current.type === 'JSXIdentifier' ? current.name : undefined;
}

function noDsClassOverride(context) {
  const modules = (context.options[0]?.modules ?? DS_MODULES).map(source => new RegExp(source));
  // A design system story imports the component it shows from its own folder, so a relative import counts.
  if (/(^|\/)ds\/.*\.stories\.[jt]sx?$/.test(context.filename)) modules.push(/^\./);
  const dsNames = new Set();
  // A constant holding a class list (`const ROW_CLASS = '…'`) is read where the class string refers to it.
  const resolve = identifier => constantInit(context.sourceCode, identifier);
  return {
    ImportDeclaration(node) {
      if (node.importKind === 'type' || !modules.some(pattern => pattern.test(node.source.value))) return;
      node.specifiers.forEach(specifier => {
        if (specifier.importKind !== 'type') dsNames.add(specifier.local.name);
      });
    },
    JSXOpeningElement(node) {
      const root = jsxRootName(node.name);
      const ds = Boolean(root && dsNames.has(root));
      const tag = context.sourceCode.getText(node.name);
      for (const attribute of node.attributes) {
        if (attribute.type !== 'JSXAttribute' || attribute.name.type !== 'JSXIdentifier') continue;
        if (!/^(className|\w+ClassName)$/.test(attribute.name.name)) continue;
        const classes = [
          ...new Set(
            attributeClassStrings(attribute.value, [], resolve).flatMap(text => text.split(/\s+/).filter(Boolean)),
          ),
        ];
        if (ds) {
          const restyling = classes.filter(raw => restylesComponent(raw) || isImportant(raw));
          if (!restyling.length) continue;
          context.report({
            node: attribute,
            message:
              `<${tag}> is restyled at the call site (${restyling.join(' ')}). Use its props or variants, or add ` +
              `one to the component. Its ${attribute.name.name} may only place it: size, flex or grid placement, ` +
              `margin, position, without \`!\`.`,
          });
          continue;
        }
        const reaching = classes.filter(raw => restylesChildren(raw) || isImportant(raw));
        if (!reaching.length) continue;
        context.report({
          node: attribute,
          message:
            `<${tag}> restyles what it holds (${reaching.join(' ')}). Style a child on itself: a design-system part ` +
            `through its props (Icon size and tone, Txt tone, MarkdownRenderer tone), an element of yours with its own ` +
            `className. A parent may only lay its children out, and \`!\` never wins over a component.`,
        });
      }
    },
  };
}

// --- notice-action -------------------------------------------------------------------------------------
// A Notice stacks its children in a column, so a button among them stretches across the notice. Its buttons go in
// `action`, which lays them out at their own size (`actionPlacement="end"` for the right side). Reported:
//   a button-like element among a <Notice>'s children   <Notice><Notice.Message>…</Notice.Message><Button /></Notice>
//   a <Notice.Button> anywhere in a <Notice>'s children   <Notice><div className="self-start"><Notice.Button /></div></Notice>
// Through fragments, conditionals and `&&`. A button inside other content (a link in the message, a copy button beside
// a code block) is left alone: only a direct child stretches.
const NOTICE_ACTION_MESSAGE =
  'Pass a Notice\'s buttons through its `action` prop, not its children: children stack in a column and stretch a button across the notice. Use `actionPlacement="end"` for a right-side action.';

const isNoticeName = name => name === 'Notice';
const isNoticeButtonName = name => name === 'Notice.Button';
const isButtonLikeName = name => name === 'button' || /(^|\.)\w*Button$/.test(name) || /^Button\w*$/.test(name);

function noticeAction(context) {
  const report = node => context.report({ node, message: NOTICE_ACTION_MESSAGE });

  // The elements a child expression renders in place: `{cond ? <A /> : <B />}`, `{ok && <A />}`, `<>…</>`.
  function directChildren(node, out = []) {
    if (!node) return out;
    switch (node.type) {
      case 'JSXElement':
        out.push(node);
        break;
      case 'JSXFragment':
        node.children.forEach(child => directChildren(child, out));
        break;
      case 'JSXExpressionContainer':
      case 'ParenthesizedExpression':
        directChildren(node.expression, out);
        break;
      case 'ConditionalExpression':
        directChildren(node.consequent, out);
        directChildren(node.alternate, out);
        break;
      case 'LogicalExpression':
        directChildren(node.right, out);
        break;
    }
    return out;
  }

  return {
    JSXElement(node) {
      const name = jsxName(node.openingElement.name);
      if (isNoticeName(name)) {
        for (const child of node.children.flatMap(child => directChildren(child))) {
          const childName = jsxName(child.openingElement.name);
          if (isButtonLikeName(childName) && !isNoticeButtonName(childName)) report(child.openingElement);
        }
        return;
      }
      if (!isNoticeButtonName(name)) return;
      // Inside a Notice's children rather than its `action`: reached its element before any `action` attribute.
      for (let current = node.parent; current; current = current.parent) {
        if (current.type === 'JSXAttribute') return;
        if (current.type === 'JSXElement' && isNoticeName(jsxName(current.openingElement.name))) {
          report(node.openingElement);
          return;
        }
      }
    },
  };
}

const plugin = {
  meta: { name: 'playground-ui' },
  rules: {
    'icon-button-size': { meta: { type: 'suggestion', schema: false }, create: iconButtonSize },
    'button-icon-prop': { meta: { type: 'suggestion', schema: false }, create: buttonIconProp },
    'button-loading': { meta: { type: 'suggestion', schema: false }, create: buttonLoading },
    'icon-size-from-parent': { meta: { type: 'suggestion', schema: false }, create: iconSizeFromParent },
    'text-role': { meta: { type: 'suggestion', schema: false }, create: textRole },
    'txt-tone': { meta: { type: 'suggestion', schema: false }, create: txtTone },
    'font-mono': { meta: { type: 'suggestion', schema: false }, create: fontMono },
    'no-barrel-imports': { meta: { type: 'suggestion', schema: false }, create: noBarrelImports },
    'placeholder-text': { meta: { type: 'suggestion', schema: false }, create: placeholderText },
    'no-text-separators': noTextSeparators,
    'no-text-layout-spacing': noTextLayoutSpacing,
    'no-page-width': { meta: { type: 'suggestion', schema: false }, create: noPageWidth },
    'page-layout-props': { meta: { type: 'problem', schema: false }, create: pageLayoutProps },
    'date-locale': { meta: { type: 'suggestion', schema: false }, create: dateLocale },
    'no-page-spacing': { meta: { type: 'suggestion', schema: false }, create: noPageSpacing },
    'spacing-scale': { meta: { type: 'suggestion', schema: false }, create: spacingScaleRule },
    'no-ds-class-override': { meta: { type: 'suggestion', schema: false }, create: noDsClassOverride },
    'disclosure-chevron': { meta: { type: 'suggestion', schema: false }, create: disclosureChevron },
    'notice-action': { meta: { type: 'problem', schema: false }, create: noticeAction },
  },
};

const withLevel = (rules, level) => Object.fromEntries(rules.map(rule => [`playground-ui/${rule}`, level]));

// Every rule on. An app extends this config and lists only its opt-outs, each with a reason:
//
//   import { recommended } from '@mastra/playground-ui/oxlint';
//   export default defineConfig({
//     extends: [recommended],
//     overrides: [{ files: ['src/legacy/**'], rules: { 'playground-ui/text-role': 'off' } }],
//   });
export const recommended = {
  // Absolute, so the plugin loads from this package whichever config extends it.
  jsPlugins: [fileURLToPath(new URL('./index.js', import.meta.url))],
  rules: withLevel(Object.keys(plugin.rules), 'error'),
  overrides: [
    {
      // A story frames a component for the canvas: a centred demo column, sample copy, a glyph at a raw size.
      files: ['**/*.{stories,story}.*'],
      rules: withLevel(
        [
          'text-role',
          'txt-tone',
          'font-mono',
          'icon-size-from-parent',
          'no-page-width',
          'no-text-separators',
          'no-text-layout-spacing',
        ],
        'off',
      ),
    },
    {
      // Tests, mocks, fixtures and generated code aren't UI anyone sees.
      files: ['**/*.{test,spec}.*', '**/{e2e,test,tests,__tests__,__mocks__,__fixtures__,fixtures,generated}/**'],
      rules: withLevel(Object.keys(plugin.rules), 'off'),
    },
  ],
};

export default plugin;
