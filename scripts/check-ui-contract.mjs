import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * Static host-settings UI layout contract gate — canonical-v3 (FAST HINT ONLY).
 *
 * 快速提示：本脚本只做零误报的字面量/直接结构检测，不再作为结构正确性的证明。
 * 结构正确性以 scripts/ui-structure / verify:ui 的运行时检查（G2，渲染真实组件树）为准。
 * (GATE-REDESIGN §3.4; SPIKE-REPORT §3.6.)
 *
 * Retained rules (U3/U4/U5a behavior unchanged from canonical-v2; U1 broadened in v3-r3):
 *   U1: SettingsSection/SettingsGroup must not use the `trailing` attribute (HeadingTrailing
 *       is a heading-only slot: height:0, flexShrink:1 — text buttons collapse on narrow
 *       screens). v3-r3 (R4-v3 B1): literal SettingsCard/Settings* rows inside `info` or
 *       `trailing` are also flagged — host renders info inside Text (SettingsInfoTip), so
 *       cards/rows there are illegal nesting. Quick hint only; dynamic writings are proven
 *       by the runtime G2 check (rule U6).
 *   U3: row components' `label` must not be an empty / whitespace-only string literal.
 *   U4: SettingsCard must not nest inside another SettingsCard at any JSX depth (same file).
 *   U5a: a Fragment reaching a SettingsCard child slot (directly, via conditionals or a .map
 *       callback) must not carry two or more elements — the host SettingsCard draws dividers
 *       only between DIRECT children (Children.toArray flattens arrays, not Fragments or
 *       components; Paseo v0.20.3 packages/app/src/components/settings/index.tsx, COMMON §5.1;
 *       re-verified unchanged on Paseo v0.21.5 via the desktop web bundle SettingsCard).
 *
 * Removed in v3 (do NOT re-add; the runtime G2 check covers these classes by construction):
 *   U2 "nearest JSX element ancestor" heuristic — false-positived legal patterns
 *       (children passthrough, single-row variable roots, aliased Fragments/cards: R4 S4,
 *       SPIKE §3.3(a) fixtures N/R/S/T render clean).
 *   U5b "component root returns a multi-row Fragment" — call-site dependent (legal when the
 *       component is used outside a card); the runtime U5 "at most one row per card slot"
 *       catches exactly the harmful cases (SPIKE §3.3, GATE-REDESIGN §3.3/§3.4).
 *
 * Parsing uses the TypeScript AST (ScriptKind per extension), never regex over source text.
 * Self-contained; only depends on DEFAULT_ROOT (repository root derived from its own location),
 * so every plugin repository reuses it verbatim (canonical-gates-v3.sha256).
 */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..');

const ROW_COMPONENTS = new Set(['SettingsRow', 'SettingsSwitch', 'SettingsSelect', 'SettingsInput', 'SettingsAction']);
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

    if (tag === 'SettingsSection' || tag === 'SettingsGroup') {
      const trailing = findAttribute(node, 'trailing');
      if (trailing) {
        report('U1', trailing, 'SettingsSection/SettingsGroup.trailing is a heading-only slot (HeadingTrailing height:0, flexShrink:1); move text actions into the section body (first/last direct child of SettingsCard).');
      }
      // v3-r3 (R4-v3 B1) quick hint: literal SettingsCard / Settings* rows inside
      // info/trailing are heading-slot misuse (host: info renders inside Text via
      // SettingsInfoTip; trailing is height:0). Dynamic writings are G2's job.
      for (const slotName of ['info', 'trailing']) {
        const attr = findAttribute(node, slotName);
        if (!attr?.initializer) continue;
        const found = new Set();
        const scan = (n) => {
          if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
            const t = jsxTagName(n);
            if (t === 'SettingsCard' || ROW_COMPONENTS.has(t)) found.add(t);
          }
          ts.forEachChild(n, scan);
        };
        scan(attr.initializer);
        if (found.size > 0) {
          report('U1', attr, `SettingsSection/SettingsGroup.${slotName} must not contain SettingsCard/Settings* rows (found ${[...found].join(', ')}); heading/info slots are text/inline-only. Move cards/rows into the section body.`);
        }
      }
    }

    if (ROW_COMPONENTS.has(tag)) {
      const label = findAttribute(node, 'label');
      const labelText = literalAttributeValue(label);
      if (labelText !== undefined && labelText.trim() === '') {
        report('U3', label ?? node, `${tag}.label must not be an empty/whitespace string literal; use a meaningful label (hint for descriptions) or plain Text.`);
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
    console.error('UI contract check FAILED (fast hint): host settings layout rules U1/U3/U4/U5a violated.');
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}: [${v.rule}] ${v.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`UI contract check passed (fast hint): ${result.scanned.length} client-reachable source files; U1/U3/U4/U5a clean. Structural correctness is proven by scripts/ui-structure / verify:ui runtime tests.`);
  }
}