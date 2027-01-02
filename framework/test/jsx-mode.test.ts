import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needsProductionRespawn, pinsProductionJsx } from "../src/jsx-mode";

const dirs: string[] = [];
const project = (tsconfig?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "optz-jsx-"));
  dirs.push(dir);
  if (tsconfig !== undefined) writeFileSync(join(dir, "tsconfig.json"), tsconfig);
  return dir;
};
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test.each([
  ['{"compilerOptions":{"jsx":"react-jsx"}}', true],
  ['{\n  // app settings\n  "compilerOptions": {\n    "jsx": "react-jsx", /* pinned */\n    "paths": { "@/*": ["./app/*"] },\n  },\n}', true],
  ['{"compilerOptions":{"jsx":"react-jsxdev"}}', false],
  ['{"compilerOptions":{"jsx":"preserve"}}', false],
  ['{"compilerOptions":{}}', false],
  ['{"extends":"./base.json"}', false],
  ["not json", false],
])("pinsProductionJsx(%j) is %p", (tsconfig, expected) => {
  expect(pinsProductionJsx(project(tsconfig))).toBe(expected);
});

test("a missing tsconfig doesn't count as pinned", () => {
  expect(pinsProductionJsx(project())).toBe(false);
});

test("only start skips the re-run, and only when NODE_ENV is unset and tsconfig pins react-jsx", () => {
  const pinned = project('{"compilerOptions":{"jsx":"react-jsx"}}');
  const unpinned = project('{"compilerOptions":{}}');
  expect(needsProductionRespawn("start", {}, pinned)).toBe(false);
  expect(needsProductionRespawn("start", {}, unpinned)).toBe(true);
  expect(needsProductionRespawn("build", {}, pinned)).toBe(true);
  expect(needsProductionRespawn("export", {}, pinned)).toBe(true);
  expect(needsProductionRespawn("start", { NODE_ENV: "production" }, unpinned)).toBe(false);
  expect(needsProductionRespawn("dev", {}, unpinned)).toBe(false);
  expect(needsProductionRespawn(undefined, {}, unpinned)).toBe(false);
});

// The skip relies on Bun using the production JSX transform for a pinned tsconfig even when
// NODE_ENV is unset at startup. If a Bun upgrade changes that, this fails before users see
// "jsxDEV is not a function".
test.each([
  ['{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"probe"}}', "jsx"],
  ['{"compilerOptions":{"jsxImportSource":"probe"}}', "jsxDEV"],
])("Bun's startup transform with tsconfig %s is %s", async (tsconfig, expected) => {
  const dir = project(tsconfig);
  mkdirSync(join(dir, "node_modules/probe"), { recursive: true });
  writeFileSync(join(dir, "node_modules/probe/package.json"), JSON.stringify({ name: "probe", exports: { "./jsx-runtime": "./rt.js", "./jsx-dev-runtime": "./rt.js" } }));
  writeFileSync(join(dir, "node_modules/probe/rt.js"), 'export const jsx = () => "jsx"; export const jsxs = jsx; export const jsxDEV = () => "jsxDEV"; export const Fragment = "f";');
  writeFileSync(join(dir, "view.tsx"), "export const out = <div />;");
  writeFileSync(join(dir, "entry.ts"), 'process.env.NODE_ENV ??= "production"; console.log((await import("./view.tsx")).out);');
  const env = { ...process.env };
  delete env.NODE_ENV;
  const proc = Bun.spawn([process.execPath, "entry.ts"], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
  expect((await new Response(proc.stdout).text()).trim()).toBe(expected);
  expect(await proc.exited).toBe(0);
});
