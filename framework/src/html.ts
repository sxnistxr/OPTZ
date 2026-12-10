import { Parser } from "htmlparser2";

/** Extract text nodes without reparsing decoded text as markup. */
export function htmlText(html: string, decodeEntities = true): string {
  if (!html.includes("<") && (!decodeEntities || !html.includes("&"))) return html;
  const text: string[] = [];
  const parser = new Parser({ ontext: (value) => text.push(value) }, { decodeEntities });
  parser.end(html);
  return text.join("");
}

const HIDDEN = new Set(["script", "style", "template", "noscript", "svg", "nav", "header", "footer", "aside", "form", "button"]);
const BLOCK = new Set(["p", "div", "section", "article", "ul", "ol", "li", "tr", "table", "blockquote", "figure", "dl", "dd", "dt"]);

/** Linear HTML parsing shared by MCP page resources and llms.txt. */
export function pageText(html: string): { title: string; description: string; text: string } {
  let text: string[] = [];
  const endings: string[] = [];
  let title = "", description = "";
  let titleDepth = 0, bodyDepth = 0, mainDepth = 0;
  let hidden = 0, pre = 0, anchor = 0;
  let sawBody = false, sawMain = false;
  const emit = (value: string) => {
    if (value && (sawMain ? mainDepth > 0 : !sawBody || bodyDepth > 0)) text.push(value);
  };
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === "title") titleDepth++;
      if (name === "meta" && attrs.name?.toLowerCase() === "description" && !description) description = attrs.content ?? "";
      if (name === "body") {
        bodyDepth++;
        if (!sawBody && !sawMain) text = [];
        sawBody = true;
      }
      if (name === "main") {
        mainDepth++;
        if (!sawMain) text = [];
        sawMain = true;
      }
      if (HIDDEN.has(name)) hidden++;
      let end = "";
      if (!hidden) {
        if (name === "a") {
          if (!anchor && !pre && attrs.href && !attrs.href.startsWith("#")) {
            emit("[");
            end = `](${attrs.href})`;
          }
          anchor++;
        } else if (!anchor && !pre) {
          if (name === "pre") { emit("\n\n```\n"); end = "\n```\n\n"; }
          else if (/^h[1-6]$/.test(name)) { emit(`\n\n${"#".repeat(Number(name[1]))} `); end = "\n\n"; }
          else if (name === "code") { emit("`"); end = "`"; }
          else if (name === "strong" || name === "b") { emit("**"); end = "**"; }
          else if (name === "li") emit("\n- ");
          else if (name === "br") emit("\n");
          if (name === "td" || name === "th") end = " | ";
          else if (BLOCK.has(name)) end = "\n";
        }
        if (name === "pre") pre++;
      }
      endings.push(end);
    },
    ontext(value) {
      if (titleDepth) title += value;
      if (!hidden) emit(value);
    },
    onclosetag(name) {
      const end = endings.pop();
      if (!hidden) {
        if (end) emit(end);
        if (name === "a") anchor--;
        if (name === "pre") pre--;
      }
      if (HIDDEN.has(name)) hidden--;
      if (name === "title") titleDepth--;
      if (name === "body") bodyDepth--;
      if (name === "main") mainDepth--;
    },
  });
  parser.end(html);
  const normalized = text.join("").split("\n").map((line) => line.replace(/[ \t]+/g, " ").trimEnd()).join("\n")
    .replace(/\n{3,}/g, "\n\n").trim();
  return { title: title.trim(), description, text: normalized };
}
