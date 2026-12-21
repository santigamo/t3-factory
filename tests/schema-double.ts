// The part of Effect's Schema the factory uses, for real: a Struct drops what nobody declared and refuses
// what is missing, so a field lost between two stages fails here and not in a live run.
type Node = { kind: string; args: any[]; decode: (v: any, at: string) => any; extra: (v: any, at: string) => string[] };
const fail = (at: string, want: string, v: any) => {
  throw new Error(`${at}: esperaba ${want}, llegó ${JSON.stringify(v)?.slice(0, 80)}`);
};
const leaf = (kind: string, ok: (v: any) => boolean): Node => ({ kind, args: [], decode: (v, at) => (ok(v) ? v : fail(at, kind, v)), extra: () => [] });

export const StrictSchema: any = {
  String: leaf("String", (v) => typeof v === "string"),
  Number: leaf("Number", (v) => typeof v === "number"),
  Boolean: leaf("Boolean", (v) => typeof v === "boolean"),
  Literals: (list: any[]): Node => ({ ...leaf(`Literals(${list.join("|")})`, (v) => list.includes(v)), args: [list] }),
  optional: (s: Node): Node => ({ kind: "optional", args: [s], decode: (v, at) => (v === undefined ? undefined : s.decode(v, at)), extra: (v, at) => (v === undefined ? [] : s.extra(v, at)) }),
  NullOr: (s: Node): Node => ({ kind: "NullOr", args: [s], decode: (v, at) => (v === null ? null : s.decode(v, at)), extra: (v, at) => (v === null ? [] : s.extra(v, at)) }),
  Array: (s: Node): Node => ({
    kind: "Array",
    args: [s],
    decode: (v, at) => (Array.isArray(v) ? v.map((x, i) => s.decode(x, `${at}[${i}]`)) : fail(at, "Array", v)),
    extra: (v, at) => (Array.isArray(v) ? v.flatMap((x, i) => s.extra(x, `${at}[${i}]`)) : []),
  }),
  Record: (_k: Node, s: Node): Node => ({
    kind: "Record",
    args: [_k, s],
    decode: (v, at) => (v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, s.decode(x, `${at}.${k}`)])) : fail(at, "Record", v)),
    extra: (v, at) => Object.entries(v || {}).flatMap(([k, x]) => s.extra(x, `${at}.${k}`)),
  }),
  Struct: (f: Record<string, Node>): Node => ({
    kind: "Struct",
    args: [f],
    decode: (v, at) => {
      if (!v || typeof v !== "object") fail(at, "Struct", v);
      const out: any = {};
      for (const [k, s] of Object.entries(f)) {
        const x = s.decode(v[k], `${at}.${k}`);
        if (x !== undefined) out[k] = x;
      }
      return out;
    },
    extra: (v, at) => Object.entries(v || {}).flatMap(([k, x]) => (x === undefined ? [] : f[k] ? f[k].extra(x, `${at}.${k}`) : [`${at}.${k}`])),
  }),
};
const plain = (v: any) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
// What T3 keeps of a value it writes down.
export const decode = (schema: any, value: any, at = "") => (schema ? schema.decode(plain(value), at) : plain(value));
// What it would lose.
export const undeclared = (schema: any, value: any) => schema.extra(plain(value), "") as string[];
