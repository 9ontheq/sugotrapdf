// npm's "version" hook: `npm version patch|minor|major` (from app/) bumps
// package.json, then this copies the version to tauri.conf.json, Cargo.toml
// and Cargo.lock, commits all of them and tags v<version>. npm doesn't commit
// or tag by itself here because app/ isn't the repo root.
// Release: git push --follow-tags (the tag makes CI publish it).

import { readFileSync, writeFileSync } from "node:fs";
import { $ } from "bun";

const version: string = JSON.parse(readFileSync("package.json", "utf8")).version;

function edit(path: string, re: RegExp, to: string) {
  const s = readFileSync(path, "utf8");
  if (!re.test(s)) throw new Error(`no version in ${path}`);
  writeFileSync(path, s.replace(re, to));
}
edit("src-tauri/tauri.conf.json", /("version":\s*")[^"]+(")/, `$1${version}$2`);
edit("src-tauri/Cargo.toml", /^(version = ")[^"]+(")/m, `$1${version}$2`);
edit("src-tauri/Cargo.lock", /(name = "sugotrapdf"\nversion = ")[^"]+(")/, `$1${version}$2`);

const files = [
  "package.json",
  "package-lock.json",
  "src-tauri/tauri.conf.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
];
await $`git add ${files}`;
await $`git commit -m ${`Release v${version}`}`;
// annotated: git push --follow-tags only pushes annotated tags
await $`git tag -a v${version} -m ${`v${version}`}`;
console.log(`v${version} committed and tagged; release with: git push --follow-tags`);
