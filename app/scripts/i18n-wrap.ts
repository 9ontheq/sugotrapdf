// bun scripts/i18n-wrap.ts [--keys out.json]
// Wraps the UI's Japanese strings in tr() (src/i18n.ts):
//   "保存しました"        -> tr("保存しました")
//   `${n} ページ`         -> tr("{0} ページ", n)
// Strings already in tr(), import paths, type literals and property names are
// left alone. With --keys, also writes every key (for locales/en.ts).

import * as ts from "typescript";
import { readFileSync, readdirSync, writeFileSync } from "fs";

const jp = /[぀-ヿ㐀-鿿！-｠　-〿]/;
const keys = new Set<string>();

function isT(n: ts.Node) {
  const p = n.parent;
  return !!p && ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === "tr";
}

function skip(n: ts.Node) {
  const p = n.parent;
  if (!p) return true;
  if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isLiteralTypeNode(p)) return true;
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.name === n) return true;
  if (ts.isElementAccessExpression(p) && p.argumentExpression === n) return true;
  return isT(n);
}

function rewrite(sf: ts.SourceFile): { text: string; changed: boolean } {
  const text = sf.text;
  let changed = false;
  const rw = (n: ts.Node): string => {
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && jp.test(n.text) && !skip(n)) {
      keys.add(n.text);
      changed = true;
      return `tr(${JSON.stringify(n.text)})`;
    }
    if (ts.isTemplateExpression(n) && !skip(n)) {
      let key = n.head.text;
      n.templateSpans.forEach((sp, i) => (key += `{${i}}` + sp.literal.text));
      if (jp.test(key)) {
        keys.add(key);
        changed = true;
        const args = n.templateSpans.map((sp) => rw(sp.expression));
        return `tr(${JSON.stringify(key)}, ${args.join(", ")})`;
      }
    }
    let out = "";
    let pos = n === sf ? 0 : n.getStart(sf);
    n.forEachChild((c) => {
      out += text.slice(pos, c.getStart(sf));
      out += rw(c);
      pos = c.getEnd();
    });
    return out + text.slice(pos, n.getEnd());
  };
  let out = rw(sf);
  if (changed && !/import \{ tr \} from "\.\/i18n";/.test(out)) {
    out = out.replace(/^((?:\/\/[^\n]*\n|\s*\n)*)/, `$1import { tr } from "./i18n";\n`);
  }
  return { text: out, changed };
}

const skipFiles = new Set(["i18n.ts", "vite-env.d.ts"]);
for (const f of readdirSync("src").filter((f) => f.endsWith(".ts") && !skipFiles.has(f))) {
  const path = "src/" + f;
  const sf = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const { text, changed } = rewrite(sf);
  if (changed) writeFileSync(path, text);
}
// index.html: attributes and text, translated at start (translateDocument)
for (const m of readFileSync("index.html", "utf8").matchAll(/(?:title|aria-label|placeholder)="([^"]*)"/g)) {
  if (jp.test(m[1])) keys.add(m[1]);
}
const at = process.argv.indexOf("--keys");
if (at > 0) writeFileSync(process.argv[at + 1], JSON.stringify([...keys], null, 1));
console.log(`${keys.size} keys`);
