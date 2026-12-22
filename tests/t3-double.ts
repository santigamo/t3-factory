// T3 and Effect as the workflows use them: generators that finish at once, every step written down and read
// back through its real schema, and a journal so a test can restart the workflow from any step.
import { answerTo } from "./ask-double.ts";
import { decode, StrictSchema, undeclared } from "./schema-double.ts";

const op = (f: () => any) => ({ *[Symbol.iterator](): any { return yield* f(); } }) as any;
const now = (v: any) => op(function* () { return v; } as any);

export const Effect: any = {
  fn: (g: any) => (...a: any[]) => g(...a),
  gen: (g: any) => op(g),
  all: (list: any[]) => op(function* () { const out = []; for (const x of list) out.push(yield* x); return out; } as any),
  succeed: (v: any) => ({ run: () => v }),
  sync: (f: any) => ({ run: f, *[Symbol.iterator]() { return f(); } }),
  try: ({ try: t }: any) => ({ run: t }),
  tryPromise: ({ try: t }: any) => ({ runAsync: t }),
  promise: () => now({ ok: true, summary: {} }),
};
export const Option: any = { isNone: (x: any) => x === null, isOption: () => false };

export class Stopped extends Error {}

export function makeT3({ agent = (_n: string, _s: any): any => { throw new Error("no agent"); }, wait = (_n: string): any => null, journal = new Map<string, any>() } = {}) {
  const defined: Record<string, any> = {};
  const ran: string[] = [];
  const asked: { name: string; spec: any }[] = [];
  const ask = (name: string, spec: any) => {
    if (journal.has(name)) return now(journal.get(name));
    ran.push(name);
    const r = agent(name, spec);
    const out = r.outcome === "done" ? { ...r, value: decode(spec.returns, r.value, name) } : r;
    journal.set(name, out);
    return now(out);
  };
  const T3: any = {
    workflow: (name: string, o: any, fn: any) => ((defined[name] = { fn, ...o }), { name, fn }),
    title: () => now(null),
    tags: () => now(null),
    step: (name: string, o: any, eff: any) => ({
      *[Symbol.iterator](): any {
        if (journal.has(name)) return decode(o.returns, journal.get(name), name);
        ran.push(name);
        const v = decode(o.returns, eff.runAsync ? yield eff.runAsync() : eff.run(), name);
        journal.set(name, v);
        return v;
      },
    }),
    stop: (why: string) => op(function* () { throw new Stopped(why); } as any),
    wait: (name: string, spec: any) => {
      if (journal.has(name)) return now(journal.get(name));
      ran.push(name);
      const r = wait(name);
      const out = r === null ? null : { ...r, value: decode(spec.returns, r.value, name) };
      journal.set(name, out);
      return now(out);
    },
    // `wait` says what the person decided for the whole group.
    ask: (name: string, spec: any) => {
      if (journal.has(name)) return now(journal.get(name));
      ran.push(name);
      asked.push({ name, spec });
      const out = answerTo(name, spec, wait(name));
      journal.set(name, out);
      return now(out);
    },
    sleep: () => op(function* () { throw new Stopped("HALT"); } as any),
    agent: Object.assign(ask, { try: ask }),
  };
  // Only async steps yield: their promise is awaited here.
  async function run(name: string, sent: any) {
    const { fn, returns, payload: schema } = defined[name];
    const lost = undeclared(schema, sent);
    if (lost.length) throw new Error(`T3 perdería al entrar en ${name}: ${lost.join(", ")}`);
    const it = fn(decode(schema, sent, "payload"), { id: "child1" });
    let r = it.next();
    while (!r.done) {
      try {
        r = it.next(await r.value);
      } catch (err) {
        r = it.throw(err);
      }
    }
    return decode(returns, r.value, "result");
  }
  return { T3, ran, asked, journal, run };
}
export { StrictSchema };
