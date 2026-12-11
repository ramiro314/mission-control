import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BUILTIN_PERSONAS } from "../src/server/workflows/builtin-personas.ts";
import { BUILTIN_WORKFLOWS } from "../src/server/workflows/builtin-workflows.ts";
import { resolvePersonaExecution, resolveWorkflowNodeExecution } from "../src/server/workflows/personas.ts";
import type { PublishedWorkflowNode } from "../src/shared/workflow.ts";

type PersonaNode = Extract<PublishedWorkflowNode, { kind: "persona" }>;

const CLAUDE = { id: "claude", source: "config", unknown: null } as const;
const CODEX = { id: "codex", source: "config", unknown: null } as const;

// The version number that introduced inherited routing in each built-in, and the digest of
// every version before it, captured from the catalog before it was appended. Versions are
// looked up by number, never by position, so a later appended version leaves this contract
// and its digests valid. Bindings pinned to the earlier versions must keep every byte.
// Fork: every built-in but Local Plan Validation carries the fork's issue closing line version,
// so inherited routing is one version later than upstream's, the fork-only No-Mistakes Review
// (Affected tests) takes it too, and the digests are the fork's (2026-12-02 sync).
const INHERITED_ROUTING: Record<string, { version: number; pinnedDigest: string }> = {
  "builtin-workflow:no-mistakes-review": { version: 25, pinnedDigest: "bfa604cdf50741fc87814c5490e60b216cedc800e76860748dba8d81e5edbf0d" },
  "builtin-workflow:general-review": { version: 5, pinnedDigest: "2c1be6cc40912248ab40203e0f478992bd96516df4f52057278094a1826a3b58" },
  "builtin-workflow:bug-fix-review": { version: 5, pinnedDigest: "744288d47d21ff2aeec526a2e15702a583e6aa43f679388e89068497dbd026fb" },
  "builtin-workflow:plan-validation": { version: 5, pinnedDigest: "f4cfbc7c8e5c45122eff27539ece28df30028e3b6d0295f585cd54377296d976" },
  "builtin-workflow:no-mistakes-review-affected-tests": { version: 4, pinnedDigest: "8f68c987d0e519ead4bffcfa4b4d4ac4b0aabeaf9fbebe5a13857c9417118468" },
  "builtin-workflow:local-plan-validation": { version: 2, pinnedDigest: "55229a7b57a7d204ea2a3ccd99d4b2193d23ab747f63c1ffaddcb0faf9cf36ed" },
  "builtin-workflow:documentation-review": { version: 4, pinnedDigest: "b883aa0804e7e2f370c380cf520da72efd2c57cc5d8705730f38d1be8c042466" },
};

const personaNodes = (nodes: readonly PublishedWorkflowNode[]): PersonaNode[] =>
  nodes.filter((node): node is PersonaNode => node.kind === "persona");

test("every built-in workflow is covered by the inherited-routing contract", () => {
  assert.deepEqual(
    BUILTIN_WORKFLOWS.map((workflow) => workflow.definition.id).sort(),
    Object.keys(INHERITED_ROUTING).sort(),
  );
});

for (const workflow of BUILTIN_WORKFLOWS) {
  const id = workflow.definition.id;
  const { version, pinnedDigest } = INHERITED_ROUTING[id]!;
  const byNumber = (number: number) => {
    const found = workflow.versions[number - 1]!;
    assert.equal(found.version, number);
    return found;
  };
  const inherited = () => byNumber(version);
  const pinned = () => byNumber(version - 1);

  test(`${id}: version ${version} pins no reviewer provider or model`, () => {
    const reviewers = personaNodes(inherited().graph.nodes);
    assert.ok(reviewers.length > 0);
    for (const node of reviewers) {
      const source = BUILTIN_PERSONAS.find((persona) => persona.id === node.persona.sourcePersonaId)!;
      assert.equal(node.persona.runner, source.runner, `${node.id} runner follows its Persona`);
      assert.equal(node.persona.model, source.model, `${node.id} model follows its Persona`);
      assert.equal(node.persona.runner, null);
      assert.equal(node.persona.model, null);
      assert.equal(node.executionOverride, undefined);
    }
  });

  test(`${id}: version ${version} changes only reviewer routing`, () => {
    const previous = pinned();
    const current = inherited();
    assert.equal(current.sourceDraftRevision, previous.sourceDraftRevision + 1);
    assert.deepEqual(current.completionPolicy, previous.completionPolicy);
    assert.equal(current.resumptionPolicy, previous.resumptionPolicy);
    assert.equal(current.evidenceReadinessPolicy, previous.evidenceReadinessPolicy);
    assert.deepEqual(current.bindingDefaults, previous.bindingDefaults);
    assert.deepEqual(current.graph.edges, previous.graph.edges);
    assert.equal(current.graph.nodes.length, previous.graph.nodes.length);
    for (const node of current.graph.nodes) {
      const old = previous.graph.nodes.find((candidate) => candidate.id === node.id)!;
      assert.ok(old, `${node.id} existed in the previous version`);
      if (node.kind !== "persona" || old.kind !== "persona") {
        assert.deepEqual(node, old);
        continue;
      }
      assert.equal(old.persona.runner, "codex", `${node.id} was pinned before`);
      assert.equal(old.persona.model, "gpt-6-sol");
      const { runner: _r, model: _m, effort: _e, ...rest } = node.persona;
      const { runner: _or, model: _om, effort: _oe, ...oldRest } = old.persona;
      assert.deepEqual(rest, oldRest, `${node.id} keeps its guidance and identity`);
    }
  });

  test(`${id}: every version before ${version} keeps its pinned routing byte for byte`, () => {
    assert.ok(workflow.versions.length >= version);
    assert.equal(
      createHash("sha256").update(JSON.stringify(workflow.versions.slice(0, version - 1))).digest("hex"),
      pinnedDigest,
      "a previously published version changed",
    );
  });

  test(`${id}: version ${version} reviewers follow the app provider while the previous pin ignores it`, () => {
    const resolveUnder = (runner: typeof CLAUDE | typeof CODEX) => (persona: PersonaNode["persona"]) =>
      resolvePersonaExecution(persona, runner, undefined);
    for (const node of personaNodes(inherited().graph.nodes)) {
      const underClaude = resolveWorkflowNodeExecution(node, resolveUnder(CLAUDE));
      assert.equal(underClaude.runner.id, "claude");
      assert.equal(underClaude.model.id, "claude-sonnet-5-5");
      assert.equal(underClaude.model.source, "default");
      assert.equal(resolveWorkflowNodeExecution(node, resolveUnder(CODEX)).runner.id, "codex");
    }
    for (const node of personaNodes(pinned().graph.nodes)) {
      const resolved = resolveWorkflowNodeExecution(node, resolveUnder(CLAUDE));
      assert.deepEqual([resolved.runner.id, resolved.model.id], ["codex", "gpt-6-sol"]);
    }
  });
}
