/**
 * Entropy Player — 源码级多语言转换插件（Vite）。
 *
 * 把 src/ 下 TypeScript 源码里「含中文的静态片段」统一包成运行时翻译调用：
 * - 字符串字面量 / 无插值模板  →  __epT('原文')
 * - 含插值的模板字符串          →  __epT`原文 ${x}`（整句模式，失败逐段翻译）
 * - 字符串拼接链                →  __epTC(['片段'], [插值])
 * - 中文对象键                  →  { [__epT('键')]: ... }
 *
 * 源码本身保持简体中文不变（tsc 仍按原源码做类型检查），只在打包时改写。
 * 插值表达式（用户数据）不会被翻译。
 */
import path from 'node:path';
import ts from 'typescript';

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const T = '__epT';
const TC = '__epTC';
const TI = '__epI';

/** 是否处于类型位置（类型位置不做改写）。 */
function isTypePosition(node) {
  return (
    ts.isTypeNode(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeParameterDeclaration(node)
  );
}

/** 这些调用的实参必须保持源语言：raw() 用于持久化 / 逻辑比较，tr() 接收源串。 */
function isSourceLangCall(parent) {
  if (!parent || !ts.isCallExpression(parent)) return false;
  const callee = parent.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
  return name === 'raw' || name === 'tr';
}

/** 把 [start, end) 区间内的所有改写应用到源码上。 */
function renderRange(src, edits, start, end) {
  const inside = edits
    .filter((edit) => edit.start >= start && edit.end <= end)
    .sort((a, b) => a.start - b.start);
  let out = '';
  let pos = start;
  for (const edit of inside) {
    out += src.slice(pos, edit.start) + edit.text;
    pos = edit.end;
  }
  return out + src.slice(pos, end);
}

/** 展开字符串拼接链，返回各部分节点。 */
function flattenConcat(node, parts) {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    flattenConcat(node.left, parts);
    flattenConcat(node.right, parts);
    return parts;
  }
  parts.push(node);
  return parts;
}

export function i18nPlugin() {
  let root = process.cwd();

  return {
    name: 'entropy-i18n',
    enforce: 'pre',

    configResolved(config) {
      root = config.root;
    },

    transform(code, id) {
      const file = id.split('?')[0].replace(/\\/g, '/');
      if (!file.endsWith('.ts') || !file.includes('/src/')) return null;
      // 运行时与词典自身不转换
      if (file.includes('/src/core/i18n/')) return null;

      const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const edits = [];
      const chains = [];
      const includesCalls = [];
      let usedT = false;
      let usedTC = false;
      let usedI = false;

      const walk = (node, inType) => {
        if (inType || isTypePosition(node)) return;
        const parent = node.parent;

        // 用界面文本做判断：X.includes('中文') → __epI(X, '中文')，兼容译文差异。
        if (ts.isCallExpression(node) && node.arguments.length === 1) {
          const callee = node.expression;
          if (
            ts.isPropertyAccessExpression(callee) &&
            callee.name.text === 'includes' &&
            (ts.isPropertyAccessExpression(callee.expression) ||
              ts.isIdentifier(callee.expression) ||
              ts.isElementAccessExpression(callee.expression) ||
              ts.isCallExpression(callee.expression))
          ) {
            const arg = node.arguments[0];
            if (
              (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
              CJK.test(arg.text)
            ) {
              const receiver = callee.expression.getText(source);
              includesCalls.push({
                start: node.getStart(source),
                end: node.getEnd(),
                text: `${TI}(${receiver}, ${JSON.stringify(arg.text)})`,
              });
              usedI = true;
              return;
            }
          }
        }

        // 字符串字面量 / 无插值模板
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          if (!CJK.test(node.text)) return;
          if (parent && (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent))) return;
          if (isSourceLangCall(parent)) return;
          const rawText = node.getText(source);
          const start = node.getStart(source);
          const end = node.getEnd();
          if (parent && ts.isPropertyAssignment(parent) && parent.name === node) {
            edits.push({ start, end, text: `[${T}(${rawText})]` });
          } else {
            edits.push({ start, end, text: `${T}(${rawText})` });
          }
          usedT = true;
          return;
        }

        // 中文对象键（标识符形式）
        if (
          ts.isIdentifier(node) &&
          CJK.test(node.text) &&
          parent &&
          ts.isPropertyAssignment(parent) &&
          parent.name === node
        ) {
          edits.push({
            start: node.getStart(source),
            end: node.getEnd(),
            text: `[${T}(${JSON.stringify(node.text)})]`,
          });
          usedT = true;
          return;
        }

        // 含插值的模板字符串：整句模式
        if (ts.isTemplateExpression(node)) {
          if (isSourceLangCall(parent)) {
            ts.forEachChild(node, (child) => walk(child, false));
            return;
          }
          const hasCjk =
            CJK.test(node.head.text) || node.templateSpans.some((span) => CJK.test(span.literal.text));
          if (hasCjk) {
            edits.push({ start: node.getStart(source), end: node.getStart(source), text: T });
            usedT = true;
          }
          ts.forEachChild(node, (child) => walk(child, false));
          return;
        }

        // 字符串拼接链
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          const parts = flattenConcat(node, []);
          const hasLiteral = parts.some(
            (part) => ts.isStringLiteral(part) || ts.isNoSubstitutionTemplateLiteral(part),
          );
          const hasCjk = parts.some(
            (part) =>
              (ts.isStringLiteral(part) || ts.isNoSubstitutionTemplateLiteral(part)) &&
              CJK.test(part.text),
          );
          const hasTemplate = parts.some(
            (part) => ts.isTemplateExpression(part) || ts.isTaggedTemplateExpression(part),
          );
          if (hasLiteral && hasCjk && !hasTemplate && parts.length > 1 && parts.some((part) => !ts.isStringLiteral(part) && !ts.isNoSubstitutionTemplateLiteral(part))) {
            chains.push({ node, parts });
          }
        }

        ts.forEachChild(node, (child) => walk(child, false));
      };

      walk(source, false);
      if (!edits.length && !chains.length && !includesCalls.length) return null;

      // includes 改写区间内的子改写全部丢弃（整段已被 __epI 覆盖）。
      const insideIncludes = (edit) =>
        includesCalls.some((call) => edit.start >= call.start && edit.end <= call.end);
      const kept = edits.filter((edit) => !insideIncludes(edit));

      // 只保留最外层的拼接链（嵌套子链会被外层整体吃掉，避免改写区间重叠）
      const outerChains = chains.filter((chain) => {
        const start = chain.node.getStart(source);
        const end = chain.node.getEnd();
        return !chains.some(
          (other) =>
            other !== chain &&
            other.node.getStart(source) <= start &&
            other.node.getEnd() >= end &&
            (other.node.getStart(source) < start || other.node.getEnd() > end),
        );
      });

      // 拼接链：整体替换为 __epTC(片段数组, 插值数组)，并吃掉区间内的子改写
      const chainEdits = [];
      const consumed = new Set();
      for (const chain of outerChains) {
        const start = chain.node.getStart(source);
        const end = chain.node.getEnd();
        const literals = [];
        const values = [];
        for (const part of chain.parts) {
          if (ts.isStringLiteral(part) || ts.isNoSubstitutionTemplateLiteral(part)) {
            literals.push(JSON.stringify(part.text));
          } else {
            literals.push('""');
            values.push(renderRange(code, kept, part.getStart(source), part.getEnd()));
          }
        }
        chainEdits.push({
          start,
          end,
          text: `${TC}([${literals.join(', ')}], [${values.join(', ')}])`,
        });
        usedTC = true;
        kept.forEach((edit, index) => {
          if (edit.start >= start && edit.end <= end) consumed.add(index);
        });
      }

      const finalEdits = kept
        .filter((_, index) => !consumed.has(index))
        .concat(chainEdits)
        .concat(includesCalls);
      finalEdits.sort((a, b) => b.start - a.start);

      let out = code;
      for (const edit of finalEdits) {
        out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
      }

      // 注入运行时导入
      const runtimeAbs = path.join(root, 'src', 'core', 'i18n', 'runtime');
      let relative = path.relative(path.dirname(file), runtimeAbs).replace(/\\/g, '/');
      if (!relative.startsWith('.')) relative = `./${relative}`;
      const names = [];
      if (usedT) names.push(`__t as ${T}`);
      if (usedTC) names.push(`__tC as ${TC}`);
      if (usedI) names.push(`__includes as ${TI}`);
      const importLine = `import { ${names.join(', ')} } from '${relative}';\n`;
      const bom = out.startsWith('\uFEFF') ? 1 : 0;
      out = out.slice(0, bom) + importLine + out.slice(bom);

      return { code: out, map: null };
    },
  };
}
