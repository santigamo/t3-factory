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

  test("every wait for a person is marked human: the server only shows those", () => {
    const kinds = new Map((TOPOLOGY.stages || []).flatMap((s) => (s.steps || []).map((x) => [x.id, x.kind])));
    for (const f of collectTsFiles(path.join(ROOT, "workflows/factory/stages"))) {
      for (const m of fs.readFileSync(f, "utf8").matchAll(/\bwait\(\s*"([^"]+)"/g)) expect([m[1], kinds.get(m[1])]).toEqual([m[1], "human"]);
    }
    const groups = collectTsFiles(path.join(ROOT, "workflows/factory/stages")).flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(/\bgrupo(?::| =) ["`]([a-z-]+)/g)].map((m) => m[1]));
    expect(groups.sort()).toEqual(["ampliar-alcance", "decidir-hallazgos", "revision-humana"]);
    for (const g of groups) expect([g, kinds.get(g)]).toEqual([g, "human"]);
  });

  test("the graph has a place for every step of 04, and names no step that is gone", () => {
    const src = fs.readFileSync(path.join(ROOT, "apps/factory-ui/src/components/WorkflowGraph.jsx"), "utf8");
    const block = src.slice(src.indexOf("const STEP_POSITIONS"), src.indexOf("const STAGE_LAYOUT"));
    const placed = [...block.matchAll(/^  "?([\w-]+)"?: \{ x:/gm)].map((m) => m[1]);
    for (const s of TOPOLOGY.stages.find((x) => x.id === "review").steps) expect(placed).toContain(s.id);
    for (const id of placed) expect(collectStepIdsFromTopology().has(id)).toBe(true);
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

  test("every stageEdge references valid stage IDs and step IDs", () => {
    const stageIds = new Set((TOPOLOGY.stages || []).map((s) => s.id));
    const stepIds = collectStepIdsFromTopology();
    expect(Array.isArray(TOPOLOGY.stageEdges)).toBe(true);
    expect(TOPOLOGY.stageEdges.length).toBeGreaterThan(0);
    for (const se of TOPOLOGY.stageEdges) {
      expect(stageIds.has(se.from)).toBe(true);
      expect(stageIds.has(se.to)).toBe(true);
      expect(stepIds.has(se.fromStep)).toBe(true);
      expect(stepIds.has(se.toStep)).toBe(true);
    }
  });
});
