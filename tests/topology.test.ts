import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const TOPOLOGY = JSON.parse(fs.readFileSync(path.join(ROOT, "workflows/factory/topology.json"), "utf8"));

function collectStepIdsFromTopology() {
  const ids = new Set();
  for (const stage of TOPOLOGY.stages || []) {
    for (const step of stage.steps || []) ids.add(step.id);
  }
  return ids;
}

function collectTsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("topology coherence", () => {
  test("every step/agent/wait name in active workflows exists in topology.json", () => {
    const ids = collectStepIdsFromTopology();
    const files = collectTsFiles(path.join(ROOT, "workflows/factory/stages"));
    const callRe = /\b(?:step|agent|wait)\(\s*"([^"]+)"/g;
    const missing = [];
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      let m;
      while ((m = callRe.exec(text)) !== null) {
        if (!ids.has(m[1])) missing.push(`${path.relative(ROOT, f)} -> "${m[1]}"`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("topology has unique stage and step IDs", () => {
    const stageIds = new Set();
    const stepIds = new Set();
    for (const stage of TOPOLOGY.stages || []) {
      expect(stageIds.has(stage.id)).toBe(false);
      stageIds.add(stage.id);
      for (const step of stage.steps || []) {
        expect(stepIds.has(step.id)).toBe(false);
        stepIds.add(step.id);
      }
    }
  });
});
