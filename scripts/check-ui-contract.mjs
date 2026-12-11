import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * Static host-settings UI layout contract gate (COMMON-R6 §3 reference implementation, revision 2: U5).
 *
 * The Paseo host settings components are FULL setting rows, not inline controls:
 *   - SettingsRow / SettingsSwitch / SettingsSelect / SettingsInput / SettingsAction render a
 *     SettingsRow with a flexBasis:160 label area (wrapping on compact screens); SettingsCard wraps
 *     every direct child in a divider row container.
 *   - SettingsSection.trailing is rendered by HeadingTrailing with { height: 0, flexShrink: 1 } —
 *     a heading-only slot for tiny icons; text buttons collapse to a sliver on narrow screens.
 *
 * Rules enforced on every local source file reachable from the client entry (index.client.ts(x)):
 *   U1: SettingsSection must not use the `trailing` attribute (other components' trailing slots,
 *       e.g. SidebarRow, are not constrained).
 *   U2: row components' nearest JSX element ancestor must be SettingsCard / SettingsSection
 *       (Fragment / conditional expressions / .map() callbacks are transparent), or the row must
 *       be the (transparent) root return value of a custom component. Embedding rows in View /
 *       Pressable / ScrollView / Text etc. is forbidden; inline switches must use react-native
 *       Switch with an accessibilityLabel.
 *   U3: row components' `label` must not be an empty / whitespace-only string literal.
 *   U4: SettingsCard must not nest inside another SettingsCard at any JSX depth.
 *   U5: SettingsCard draws a divider only between its DIRECT children — the host maps
 *       React Children.toArray(children), which flattens arrays but NOT Fragments or custom
 *       components (Paseo packages/app/src/components/settings/index.tsx, v0.20.3). So:
 *       (a) a Fragment reaching a SettingsCard child slot (directly, via conditionals or a .map
 *           callback) must not carry two or more elements;
 *       (b) a custom component's root return must not be a Fragment carrying two or more elements
 *           that include a row component — at the call site it is ONE card child, so its rows
 *           render without dividers. Return a single row, render a whole SettingsCard, or inline
 *           the rows at the call site (one conditional per row, or a keyed array).
 *
 * Parsing uses the TypeScript AST (ScriptKind per extension), never regex over source text.
 * The script is self-contained and only depends on DEFAULT_ROOT (the repository root derived from
 * its own location), so other plugin repositories can reuse it verbatim.
 */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..');

const ROW_COMPONENTS = new Set(['SettingsRow', 'SettingsSwitch', 'SettingsSelect', 'SettingsInput', 'SettingsAction']);
const ROW_CONTAINERS = new Set(['SettingsCard', 'SettingsSection']);
const CARD_DIVIDER_NOTE = 'the host SettingsCard draws dividers only between its direct children (Children.toArray flattens arrays, not Fragments or components)';

function scriptKindFor(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function resolveLocalImport(specifier, fromFile) {
  const base = resolve(dirname(fromFile), specifier);
  const ext = extname(base);
  const candidates = [];
  if (ext === '.js' || ext === '.mjs') {
    const stem = base.slice(0, -ext.length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, base);
  } else if (ext) {
    candidates.push(base);
  } else {
    candidates.push(
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.mjs`,
      join(base, 'index.ts'),
      join(base, 'index.tsx'),
    );
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function isSourceFile(filePath) {
  return /\.[cm]?[jt]sx?$/.test(filePath);
}

/** BFS over local relative imports starting from the client entry files. */
function clientReachableFiles(root) {
  const entries = ['index.client.ts', 'index.client.tsx']
    .map((file) => join(root, file))
    .filter((file) => existsSync(file));
  const visited = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = resolve(queue.shift());
    if (visited.has(file)) continue;
    visited.add(file);
    if (!isSourceFile(file)) continue;
    let src;
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const sourceFile = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, scriptKindFor(file));
    const visit = (node) => {
      let specifier = null;
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        specifier = node.moduleSpecifier.text;
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        specifier = node.moduleSpecifier.text;
      } else if (
        ts.isCallExpression(node) &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        specifier = node.arguments[0].text;
      }
      if (specifier && (specifier.startsWith('.') || specifier.startsWith('/'))) {
        const dependency = resolveLocalImport(specifier, file);
        if (dependency) queue.push(dependency);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return [...visited].filter(isSourceFile).sort();
}

function jsxTagName(node) {
  const tagName = ts.isJsxElement(node) ? node.openingElement.tagName : ts.isJsxOpeningElement(node) ? node.tagName : ts.isJsxSelfClosingElement(node) ? node.tagName : null;
  if (!tagName) return null;
  if (ts.isIdentifier(tagName)) return tagName.text;
  if (ts.isPropertyAccessExpression(tagName)) return tagName.name.text;
  return null;
}

function isJsxElementNode(node) {
  return ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node);
}

function jsxAttributesOf(node) {
  if (ts.isJsxElement(node)) return node.openingElement.attributes.properties;
  if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) return node.attributes.properties;
  return [];
}

function findAttribute(node, name) {
  return jsxAttributesOf(node).find(
    (attribute) => ts.isJsxAttribute(attribute) && ts.isIdentifier(attribute.name) && attribute.name.text === name,
  );
}

/** Returns the literal string value of a JSX attribute when it is a plain (template) string. */
function literalAttributeValue(attribute) {
  const initializer = attribute?.initializer;
  if (!initializer) return undefined;
  if (ts.isStringLiteral(initializer)) return initializer.text;
  if (ts.isJsxExpression(initializer) && initializer.expression) {
    const expression = initializer.expression;
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
  }
  return undefined;
}

function isFragmentNode(node) {
  return ts.isJsxFragment(node) || (ts.isJsxElement(node) && jsxTagName(node) === 'Fragment');
}

/** Expressions a function returns as its render output (nested functions excluded). */
function returnedExpressions(fn) {
  if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isFunctionDeclaration(fn))) return [];
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out = [];
  const walk = (node) => {
    if (ts.isReturnStatement(node)) {
      if (node.expression) out.push(node.expression);
      return;
    }
    if (ts.isFunctionLike(node)) return;
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(fn.body, walk);
  return out;
}

/**
 * Runtime children produced by one JSX child slot, transparent through JSX expressions,
 * parentheses, conditionals, logical operators, array literals and .map callbacks (arrays are
 * flattened by Children.toArray; `many` marks units repeated by .map).
 */
function slotUnits(node, many = false, out = []) {
  if (!node || ts.isJsxText(node)) return out;
  if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node)) return slotUnits(node.expression, many, out);
  if (ts.isConditionalExpression(node)) {
    slotUnits(node.whenTrue, many, out);
    slotUnits(node.whenFalse, many, out);
    return out;
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) slotUnits(node.left, many, out);
    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      slotUnits(node.right, many, out);
    }
    return out;
  }
  if (ts.isArrayLiteralExpression(node)) {
    for (const element of node.elements) slotUnits(element, many, out);
    return out;
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'map') {
    for (const expression of returnedExpressions(node.arguments[0])) slotUnits(expression, true, out);
    return out;
  }
  if (ts.isJsxFragment(node) || ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) out.push({ node, many });
  return out;
}

/** Elements a Fragment renders, expanding nested Fragments; `.map` units count as two or more. */
function fragmentElements(fragment, out = []) {
  for (const child of fragment.children ?? []) {
    for (const unit of slotUnits(child)) {
      if (isFragmentNode(unit.node)) {
        const before = out.length;
        fragmentElements(unit.node, out);
        if (unit.many) for (let i = before, end = out.length; i < end; i += 1) out[i] = { ...out[i], many: true };
      } else {
        out.push(unit);
      }
    }
  }
  return out;
}

const renderedCount = (elements) => elements.reduce((sum, element) => sum + (element.many ? 2 : 1), 0);

/** Capitalized function components: `function Name()`, `const Name = () =>`, `const Name = memo(() =>)`. */
function componentFunction(node) {
  if (ts.isFunctionDeclaration(node) && node.name && /^[A-Z]/.test(node.name.text)) return { name: node.name.text, fn: node };
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /^[A-Z]/.test(node.name.text) && node.initializer) {
    let init = node.initializer;
    while (ts.isParenthesizedExpression(init)) init = init.expression;
    if (ts.isCallExpression(init) && init.arguments.length > 0) init = init.arguments[0];
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return { name: node.name.text, fn: init };
  }
  return null;
}

function checkFile(file, src, violations) {
  const sourceFile = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const report = (rule, node, message) => {
    violations.push({ file, line: lineOf(node), rule, message });
  };

  const ancestors = [];
  const checkJsxElement = (node) => {
    const tag = jsxTagName(node);
    if (!tag) return;

    if (tag === 'SettingsSection') {
      const trailing = findAttribute(node, 'trailing');
      if (trailing) {
        report('U1', trailing, 'SettingsSection.trailing is a heading-only slot (HeadingTrailing height:0, flexShrink:1); move text actions into the section body (first/last direct child of SettingsCard).');
      }
    }

    if (ROW_COMPONENTS.has(tag)) {
      const label = findAttribute(node, 'label');
      const labelText = literalAttributeValue(label);
      if (labelText !== undefined && labelText.trim() === '') {
        report('U3', label ?? node, `${tag}.label must not be an empty/whitespace string literal; use a meaningful label (hint for descriptions) or plain Text.`);
      }

      // U2: nearest JSX element ancestor, transparent through Fragment / expressions /
      // conditionals / .map callbacks / attribute slots.
      let nearest = null;
      let sawReturnContext = false;
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const ancestor = ancestors[i];
        if (isJsxElementNode(ancestor)) {
          // Explicit <Fragment> (and React.Fragment) is transparent exactly like <>...</>.
          if (jsxTagName(ancestor) === 'Fragment') continue;
          nearest = ancestor;
          break;
        }
        if (ts.isReturnStatement(ancestor) || (ts.isArrowFunction(ancestor) && !ts.isBlock(ancestor.body))) {
          sawReturnContext = true;
        }
      }
      if (nearest) {
        const nearestTag = jsxTagName(nearest);
        if (!ROW_CONTAINERS.has(nearestTag ?? '')) {
          report('U2', node, `${tag} is a full settings row but its nearest JSX element ancestor is <${nearestTag ?? '?'}>; rows may only sit directly in SettingsCard/SettingsSection (Fragment/conditional/.map transparent) or be a custom component's root return. Use react-native Switch (with accessibilityLabel) for inline switches.`);
        }
      } else if (!sawReturnContext) {
        report('U2', node, `${tag} is a full settings row but is neither placed in SettingsCard/SettingsSection nor returned as a custom component's root value.`);
      }
    }

    if (tag === 'SettingsCard' && ts.isJsxElement(node)) {
      for (const child of node.children) {
        for (const unit of slotUnits(child)) {
          if (!isFragmentNode(unit.node)) continue;
          if (renderedCount(fragmentElements(unit.node)) >= 2) {
            report('U5', unit.node, `A Fragment in a SettingsCard child slot renders several elements inside ONE divider container; ${CARD_DIVIDER_NOTE}. Make every row a direct card child (one conditional per row, or a keyed array).`);
          }
        }
      }
    }

    if (tag === 'SettingsCard') {
      for (const ancestor of ancestors) {
        if (isJsxElementNode(ancestor) && jsxTagName(ancestor) === 'SettingsCard') {
          report('U4', node, 'SettingsCard must not nest inside another SettingsCard at any JSX depth.');
          break;
        }
      }
    }
  };

  const checkComponent = (component) => {
    for (const expression of returnedExpressions(component.fn)) {
      for (const unit of slotUnits(expression)) {
        if (!isFragmentNode(unit.node)) continue;
        const elements = fragmentElements(unit.node);
        if (renderedCount(elements) >= 2 && elements.some((element) => ROW_COMPONENTS.has(jsxTagName(element.node) ?? ''))) {
          report('U5', unit.node, `${component.name} returns several elements including settings rows in a Fragment; inside a SettingsCard <${component.name}/> is ONE child, so ${CARD_DIVIDER_NOTE}. Return a single row, render a whole SettingsCard, or inline the rows at the call site.`);
        }
      }
    }
  };

  const visit = (node) => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      checkJsxElement(node);
    }
    const component = componentFunction(node);
    if (component) checkComponent(component);
    ancestors.push(node);
    ts.forEachChild(node, visit);
    ancestors.pop();
  };
  visit(sourceFile);
}

export function checkUiContract(root = DEFAULT_ROOT) {
  const scanned = clientReachableFiles(root);
  const violations = [];
  for (const file of scanned) {
    let src;
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    checkFile(file, src, violations);
  }
  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return { scanned, violations };
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  const result = checkUiContract();
  if (result.violations.length > 0) {
    console.error('UI contract check FAILED: host settings layout rules U1-U5 violated.');
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}: [${v.rule}] ${v.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`UI contract check passed: ${result.scanned.length} client-reachable source files; U1-U5 clean.`);
  }
}
