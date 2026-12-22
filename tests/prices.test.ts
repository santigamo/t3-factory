import { expect, test } from "bun:test";

// The price reader is Python: run its tests so `bun test` covers them too.
test("prices.py (python unittest)", () => {
  const res = Bun.spawnSync(["python3", "-I", "tests/prices_test.py"], { cwd: `${import.meta.dir}/..` });
  const out = res.stderr.toString() + res.stdout.toString();
  if (res.exitCode !== 0) console.error(out);
  expect(res.exitCode).toBe(0);
});
