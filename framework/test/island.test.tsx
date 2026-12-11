import { expect, test } from "bun:test";
import { Suspense } from "react";
import { renderToString } from "react-dom/server";
import { island } from "../src/island";
import { renderPage, type Assets, type RenderInput } from "../src/render";
import { resolveConfig } from "../src/types";

const Counter = ({ start }: { start: number }) => <button>{start}</button>;

test("islands render their HTML inside a marked wrapper with JSON props", () => {
  const I = island("components/Counter.island.tsx", Counter, "visible");
  const html = renderToString(<I start={3} />);
  expect(html).toBe('<optz-island data-id="components/Counter.island.tsx" data-props="{&quot;start&quot;:3}" data-hydrate="visible"><button>3</button></optz-island>');
});

test("an island inside an island renders inline (the outer one owns it)", () => {
  const Inner = island("Inner", Counter);
  const Outer = island("Outer", () => <div><Inner start={1} /></div>);
  const html = renderToString(<Outer />);
  expect(html.match(/<optz-island/g)).toHaveLength(1);
});

test("concurrent streamed and prerendered renders share one React server renderer without warnings", async () => {
  const Island = island("components/Counter.island.tsx", Counter, "load");
  const Slow = async ({ n }: { n: number }) => {
    await Bun.sleep(5);
    return <Island start={n} />;
  };
  const Page = ({ data }: { data: unknown }) => (
    <Suspense fallback={<p>loading</p>}>
      <Slow n={(data as { n: number }).n} />
    </Suspense>
  );
  const config = resolveConfig({});
  const assets: Assets = { entry: "/assets/entry.js", css: [], preload: [] };
  const input = (n: number): RenderInput => ({
    page: { default: Page, loader: async () => ({ n }) },
    layouts: [],
    pattern: "/",
    pathname: "/",
    params: {},
    ctx: { request: new Request("http://localhost/"), url: new URL("http://localhost/"), locals: {} },
  });

  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const results = await Promise.all(
      Array.from({ length: 16 }, async (_, i) => {
        const res = await renderPage(input(i), assets, config, { stream: i % 2 === 0 });
        if (res.kind === "stream") return await new Response(res.stream).text();
        if (res.kind === "page") return res.html;
        throw new Error(`unexpected render result: ${res.kind}`);
      }),
    );
    expect(results).toHaveLength(16);
    for (let i = 0; i < 16; i++) expect(results[i]).toContain(`<button>${i}</button>`);
  } finally {
    console.error = origError;
  }

  expect(errors.filter((m) => m.includes("multiple renderers"))).toEqual([]);
});
