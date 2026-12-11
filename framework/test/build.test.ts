// optz build/export (audit: C6, X5): a failed build keeps the last good dist/, and exported
// sites keep their redirects.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build, entryUrls } from "../src/build";
import { resolveConfig } from "../src/types";

// Inside the repo, so "optz" and React resolve from the workspace.
const root = join(import.meta.dir, "../.tmp", `app-${process.pid}`);
const file = (f: string, s: string) => {
  mkdirSync(join(root, f, ".."), { recursive: true });
  writeFileSync(join(root, f), s);
};
afterAll(() => rmSync(root, { recursive: true, force: true }));

file("app/routes/index.tsx", "export default function Home() { return <h1>home v1</h1>; }\n");
file("app/routes/old.tsx", 'import { redirect } from "optz";\nexport const loader = () => { throw redirect("/new", 308); };\nexport default function Old() { return null; }\n');
file("app/routes/new.tsx", "export default function New() { return <h1>new</h1>; }\n");

test("entryUrls resolves POSIX and Windows entry-point paths to /assets URLs", () => {
  const posixResult = {
    outputs: [
      { kind: "chunk", path: "/app/dist/static/assets/c-111111.js" },
      { kind: "entry-point", path: "/app/dist/static/assets/entry-abc123.js" },
      { kind: "entry-point", path: "/app/dist/static/assets/sub/i0-def456.js" },
    ],
  } as unknown as Awaited<ReturnType<typeof Bun.build>>;
  expect(entryUrls(posixResult, "/app/dist/static/assets")("/app/.optz/gen/entry.tsx")).toBe("/assets/entry-abc123.js");
  expect(entryUrls(posixResult, "/app/dist/static/assets")("/app/.optz/gen/i0.tsx")).toBe("/assets/sub/i0-def456.js");

  const winResult = {
    outputs: [
      { kind: "chunk", path: "C:\\app\\dist\\static\\assets\\c-111111.js" },
      { kind: "entry-point", path: "C:\\app\\dist\\static\\assets\\entry-abc123.js" },
      { kind: "entry-point", path: "C:\\app\\dist\\static\\assets\\sub\\i0-def456.js" },
    ],
  } as unknown as Awaited<ReturnType<typeof Bun.build>>;
  expect(entryUrls(winResult, "C:\\app\\dist\\static\\assets")("C:\\app\\.optz\\gen\\entry.tsx")).toBe("/assets/entry-abc123.js");
  expect(entryUrls(winResult, "C:\\app\\dist\\static\\assets")("C:\\app\\.optz\\gen\\i0.tsx")).toBe("/assets/sub/i0-def456.js");
});

test("dev islands build emits valid asset URLs and syntactically valid Fast Refresh output", async () => {
  const devRoot = join(root, "dev-islands");
  const writeDev = (f: string, s: string) => {
    mkdirSync(join(devRoot, f, ".."), { recursive: true });
    writeFileSync(join(devRoot, f), s);
  };
  writeDev("package.json", JSON.stringify({ name: "dev-islands-test", private: true }));
  writeDev(
    "app/components/Counter.island.tsx",
    'import { useState } from "react";\nexport default function Counter() {\n  const [n, setN] = useState(0);\n  return <button onClick={() => setN((v) => v + 1)}>{n}</button>;\n}\n',
  );
  writeDev("app/routes/index.tsx", 'import Counter from "../components/Counter.island";\nexport default function Home() { return <Counter />; }\n');

  const log = console.log;
  console.log = () => {};
  const manifest = await build({ root: devRoot, config: resolveConfig({}), dev: true });
  console.log = log;

  expect(manifest.entry).toMatch(/^\/assets\/entry-[^\\]+\.js$/);
  const islandUrl = Object.values(manifest.islands)[0];
  expect(islandUrl).toMatch(/^\/assets\/i0-[^\\]+\.js$/);

  const builtIsland = readFileSync(join(devRoot, ".optz/dev/static", islandUrl.slice(1)), "utf8");
  // refreshFix must rewrite `export default function Counter` so Fast Refresh does not emit
  // duplicate `const Counter = ...; var Counter = Counter;` bindings.
  expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(builtIsland)).not.toThrow();
  expect(builtIsland).not.toMatch(/\bconst\s+Counter\b[\s\S]*\bvar\s+Counter\s*=/);
});

test("export writes forwarding pages and _redirects for redirects", async () => {
  const log = console.log;
  console.log = () => {};
  await build({ root, config: resolveConfig({ features: { dynamic: false } }), exportOnly: true });
  console.log = log;
  const stub = readFileSync(join(root, "dist/static/old/index.html"), "utf8");
  expect(stub).toContain('<meta http-equiv="refresh" content="0; url=/new">');
  expect(readFileSync(join(root, "dist/static/_redirects"), "utf8")).toBe("/old /new 301\n");
});

test("a failed build leaves the previous dist/ in place", async () => {
  const log = console.log;
  console.log = () => {};
  const err = console.error;
  console.error = () => {};
  const manifest = await build({ root, config: resolveConfig({}) });
  const html = readFileSync(join(root, "dist/static/index.html"), "utf8");
  expect(html).toContain("home v1");
  expect(manifest.entry).toMatch(/^\/assets\/.+\.js$/);
  expect(html).toContain(manifest.entry);
  expect(existsSync(join(root, "dist/static", manifest.entry.slice(1)))).toBe(true);
  // A new page that fails to render (a changed file would come from the module cache).
  file("app/routes/broken.tsx", 'export default function Broken(): never { throw new Error("broken"); }\n');
  await expect(build({ root, config: resolveConfig({}) })).rejects.toThrow();
  console.log = log;
  console.error = err;
  expect(readFileSync(join(root, "dist/static/index.html"), "utf8")).toContain("home v1");
  expect(existsSync(join(root, "dist/manifest.json"))).toBe(true);
});
