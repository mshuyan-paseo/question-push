import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * Static host-settings UI layout contract gate (COMMON-R6 §3 reference implementation).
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
 *
 * Parsing uses the TypeScript AST (ScriptKind per extension), never regex over source text.
 * The script is self-contained and only depends on DEFAULT_ROOT (the repository root derived from
 * its own location), so other plugin repositories can reuse it verbatim.
 */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..');

const ROW_COMPONENTS = new Set(['SettingsRow', 'SettingsSwitch', 'SettingsSelect', 'SettingsInput', 'SettingsAction']);
const ROW_CONTAINERS = new Set(['SettingsCard', 'SettingsSection']);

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

    if (tag === 'SettingsCard') {
      for (const ancestor of ancestors) {
        if (isJsxElementNode(ancestor) && jsxTagName(ancestor) === 'SettingsCard') {
          report('U4', node, 'SettingsCard must not nest inside another SettingsCard at any JSX depth.');
          break;
        }
      }
    }
  };

  const visit = (node) => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      checkJsxElement(node);
    }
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
    console.error('UI contract check FAILED: host settings layout rules U1-U4 violated.');
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}: [${v.rule}] ${v.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`UI contract check passed: ${result.scanned.length} client-reachable source files; U1-U4 clean.`);
  }
}
