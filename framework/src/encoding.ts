type Encoding = "br" | "gzip" | "identity";
type Qualities = Partial<Record<Encoding | "*", number>>;
type Choices = [Encoding | null, Encoding | null, Encoding | null, Encoding | null];

const cache = new Map<string, Choices>();
const MAX_CACHE = 512;
const MAX_KEY_LEN = 128;
const QUALITY = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

function parse(header: string): Qualities {
  const qualities: Qualities = {};
  for (const item of header.toLowerCase().split(",")) {
    const [coding, ...parameters] = item.split(";");
    const name = coding.trim();
    if (name !== "br" && name !== "gzip" && name !== "identity" && name !== "*") continue;
    let quality = 1;
    for (const parameter of parameters) {
      const equals = parameter.indexOf("=");
      if ((equals === -1 ? parameter : parameter.slice(0, equals)).trim() !== "q") continue;
      const value = equals === -1 ? "" : parameter.slice(equals + 1).trim();
      quality = QUALITY.test(value) ? Number(value) : 0;
    }
    qualities[name] = quality;
  }
  return qualities;
}

function choose(q: Qualities, brotli: boolean, gzip: boolean): Encoding | null {
  const br = brotli ? q.br ?? q["*"] ?? 0 : 0;
  const gz = gzip ? q.gzip ?? q["*"] ?? 0 : 0;
  if (q.identity !== undefined && q.identity > Math.max(br, gz)) return "identity";
  if (br > 0 && br >= gz) return "br";
  if (gz > 0) return "gzip";
  return (q.identity ?? (q["*"] === 0 ? 0 : 1)) > 0 ? "identity" : null;
}

/** Pick an available coding, honoring explicit exclusions and quality weights. */
export function selectEncoding(header: string | null, brotli: boolean, gzip: boolean): Encoding | null {
  if (!header) return "identity";
  const index = (brotli ? 2 : 0) + (gzip ? 1 : 0);
  if (header.length > MAX_KEY_LEN) return choose(parse(header), brotli, gzip);

  let choices = cache.get(header);
  if (!choices) {
    const q = parse(header);
    choices = [choose(q, false, false), choose(q, false, true), choose(q, true, false), choose(q, true, true)];
    if (cache.size === MAX_CACHE) cache.delete(cache.keys().next().value!);
    cache.set(header, choices);
  }
  return choices[index];
}
