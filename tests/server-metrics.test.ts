import { expect, test } from "bun:test";

// The server side of the per-turn metrics is Python: run its tests so `bun test` covers them too.
test("server.py turn metrics (python unittest)", () => {
  const res = Bun.spawnSync(["python3", "-I", "tests/server_metrics_test.py"], { cwd: `${import.meta.dir}/..` });
  const out = res.stderr.toString() + res.stdout.toString();
  if (res.exitCode !== 0) console.error(out);
  expect(res.exitCode).toBe(0);
});
