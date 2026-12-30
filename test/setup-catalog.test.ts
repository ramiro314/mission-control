import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTIVE_SETUP_DEPENDENCY_IDS,
  ENVIRONMENT_ROW_METADATA,
  RETIRED_SETUP_DEPENDENCY_IDS,
  SETUP_DEPENDENCY_DISPLAY_ORDER,
  SETUP_DEPENDENCY_IDS,
  SETUP_DEPENDENCY_INFO,
  SETUP_FLAG_INPUTS,
  GH_AUTH_SIGN_IN_REMEDY,
  setupFlagsKey,
  setupReadingFlags,
  TERMINAL_PAIR_INFO,
  setupOfferedOn,
  setupPlatform,
  setupRemedy,
  type SetupPlatform,
} from "../src/shared/setup-catalog.ts";

const PLATFORMS: readonly SetupPlatform[] = ["darwin", "linux"];

test("the setup catalog is exhaustive, append-only, and carries usable remedies", () => {
  assert.deepEqual(Object.keys(SETUP_DEPENDENCY_INFO), [...ACTIVE_SETUP_DEPENDENCY_IDS]);
  assert.deepEqual(SETUP_DEPENDENCY_IDS.slice(-20), ["node-runtime", "lsof", "coderabbit-cli", "claude-mcp-trust", "codex-mcp-trust", "acli-cli", "acli-auth", "coderabbit-auth", "voice-previews", "voice-model", "voice-microphone", "macos-terminal", "factory-droid-cli", "factory-droid-key", "gemini-cli", "gemini-mcp-trust", "agy-cli", "agy-auth", "agy-mcp-trust", "herdr-app"], "new persisted ids append after existing entries");
  // The speech model and the microphone are optional Voice rows, with remedies the dashboard
  // runs itself rather than a command.
  for (const id of ["voice-model", "voice-microphone"] as const) {
    assert.equal(SETUP_DEPENDENCY_INFO[id].family, "voice", id);
    assert.equal(SETUP_DEPENDENCY_INFO[id].requirement, "optional", id);
  }
  assert.equal(SETUP_DEPENDENCY_INFO["voice-model"].remedies.darwin.kind, "voice-model-download");
  assert.equal(SETUP_DEPENDENCY_INFO["voice-microphone"].remedies.darwin.kind, "microphone-access");
  // The previews row stays in the append-only tuple only as a retired id.
  // A retired id keeps its place in the append-only tuple and nothing else: no entry, no row.
  assert.ok((RETIRED_SETUP_DEPENDENCY_IDS as readonly string[]).includes("voice-previews"));
  assert.equal((ACTIVE_SETUP_DEPENDENCY_IDS as readonly string[]).includes("voice-previews"), false);
  assert.equal(Object.hasOwn(SETUP_DEPENDENCY_INFO, "voice-previews"), false);
  assert.deepEqual(Object.keys(SETUP_DEPENDENCY_INFO).sort(), [...ACTIVE_SETUP_DEPENDENCY_IDS].sort());
  assert.equal(SETUP_DEPENDENCY_INFO["gh-cli"].requirement, "required");
  assert.equal(SETUP_DEPENDENCY_INFO["gh-auth"].requirement, "required");
  assert.deepEqual(setupRemedy(SETUP_DEPENDENCY_INFO.iterm, "darwin"), {
    kind: "command",
    purpose: "install",
    argv: ["brew", "install", "--cask", "iterm2"],
    note: "Install iTerm2 with Homebrew.",
  });
  // Homebrew, like the other terminal and CLI installs, rather than a documentation link.
  assert.deepEqual(setupRemedy(SETUP_DEPENDENCY_INFO.herdr, "darwin"), {
    kind: "command",
    purpose: "install",
    argv: ["brew", "install", "herdr"],
    note: "Install Herdr with Homebrew.",
  });
  const codeRabbit = setupRemedy(SETUP_DEPENDENCY_INFO["coderabbit-cli"], "darwin");
  assert.equal(codeRabbit.kind, "command");
  assert.deepEqual(codeRabbit.kind === "command" && [codeRabbit.purpose, codeRabbit.argv], ["install", ["brew", "install", "--cask", "coderabbit"]]);
  // Sign-in follows the install as its own row, the way acli's does.
  const signIn = SETUP_DEPENDENCY_INFO["coderabbit-auth"];
  assert.equal(signIn.family, SETUP_DEPENDENCY_INFO["coderabbit-cli"].family);
  const signInRemedy = setupRemedy(signIn, "darwin");
  assert.equal(signInRemedy.kind, "command");
  assert.deepEqual(signInRemedy.kind === "command" && [signInRemedy.purpose, signInRemedy.argv], ["sign-in", ["coderabbit", "auth", "login"]]);
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    for (const platform of PLATFORMS) {
      const remedy = setupRemedy(SETUP_DEPENDENCY_INFO[id], platform);
      if (remedy.kind === "command") {
        assert.ok(remedy.argv.length > 0, id);
        assert.ok(remedy.argv.every((part) => part.trim() === part && part.length > 0), id);
      }
      if (remedy.kind === "instruction") {
        assert.match(remedy.package, /^[a-z0-9][a-z0-9.+-]*$/, id);
        assert.match(remedy.url, /^https:\/\//, id);
      }
    }
  }
});

test("macOS keeps its Homebrew remedies, unchanged", () => {
  const darwin = Object.fromEntries(ACTIVE_SETUP_DEPENDENCY_IDS.flatMap((id) => {
    const remedy = setupRemedy(SETUP_DEPENDENCY_INFO[id], "darwin");
    return remedy.kind === "command" ? [[id, remedy.argv.join(" ")]] : [];
  }));
  assert.deepEqual(darwin, {
    "claude-cli": "npm install -g @anthropic-ai/claude-code",
    "pi-cli": "npm install -g @earendil-works/pi-coding-agent",
    tmux: "brew install tmux",
    wezterm: "brew install --cask wezterm",
    ghostty: "brew install --cask ghostty",
    "gh-cli": "brew install gh",
    iterm: "brew install --cask iterm2",
    "node-runtime": "brew install node",
    herdr: "brew install herdr",
    "coderabbit-cli": "brew install --cask coderabbit",
    "acli-cli": "brew install atlassian/acli/acli",
    "acli-auth": "acli jira auth login --web",
    "coderabbit-auth": "coderabbit auth login",
    "gemini-cli": "npm install -g @google/gemini-cli",
    "agy-auth": "agy acp --login",
  });
});

test("Linux is offered no Homebrew command and no cask, and keeps its npm and sign-in rows", () => {
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    const linux = setupRemedy(SETUP_DEPENDENCY_INFO[id], "linux");
    if (linux.kind === "command") {
      // A sign-in runs the installed tool itself, so it is the same command on every host.
      if (linux.purpose === "install") assert.equal(linux.argv[0], "npm", id);
      assert.deepEqual(linux, setupRemedy(SETUP_DEPENDENCY_INFO[id], "darwin"), id);
    }
    assert.doesNotMatch(JSON.stringify(linux), /brew|--cask/, id);
  }
  const instructions = Object.fromEntries(ACTIVE_SETUP_DEPENDENCY_IDS.flatMap((id) => {
    const remedy = setupRemedy(SETUP_DEPENDENCY_INFO[id], "linux");
    return remedy.kind === "instruction" ? [[id, remedy.package]] : [];
  }));
  assert.deepEqual(instructions, {
    tmux: "tmux",
    wezterm: "wezterm",
    ghostty: "ghostty",
    "gh-cli": "gh",
    "node-runtime": "nodejs",
    lsof: "lsof",
    "acli-cli": "acli",
  });
});

test("lsof is a Linux row only, and every other row is offered on both hosts", () => {
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    const info = SETUP_DEPENDENCY_INFO[id];
    assert.equal(setupOfferedOn(info, "linux"), true, id);
    assert.equal(setupOfferedOn(info, "darwin"), id !== "lsof", id);
  }
  assert.equal(SETUP_DEPENDENCY_INFO.lsof.requirement, "required");
  assert.equal(SETUP_DEPENDENCY_INFO.lsof.family, "runtime");
});

test("every host but macOS reads the Linux remedies", () => {
  assert.equal(setupPlatform("darwin"), "darwin");
  for (const platform of ["linux", "freebsd", "win32"]) assert.equal(setupPlatform(platform), "linux");
});

test("a follow-up step renders directly beneath the row it follows, in its family", () => {
  assert.deepEqual([...SETUP_DEPENDENCY_DISPLAY_ORDER].sort(), [...ACTIVE_SETUP_DEPENDENCY_IDS].sort());
  const at = SETUP_DEPENDENCY_DISPLAY_ORDER.indexOf("coderabbit-cli");
  assert.equal(SETUP_DEPENDENCY_DISPLAY_ORDER[at + 1], "coderabbit-auth");
  const codexTrustAt = SETUP_DEPENDENCY_DISPLAY_ORDER.indexOf("codex-mcp-trust");
  assert.equal(SETUP_DEPENDENCY_DISPLAY_ORDER[codexTrustAt + 1], "agy-mcp-trust");
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    const after = SETUP_DEPENDENCY_INFO[id].after;
    if (after) assert.equal(SETUP_DEPENDENCY_INFO[after].family, SETUP_DEPENDENCY_INFO[id].family, id);
  }
});

test("each source owns the requirement projected onto a row", () => {
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    assert.ok(["required", "recommended", "optional"].includes(SETUP_DEPENDENCY_INFO[id].requirement));
  }
  assert.equal(ENVIRONMENT_ROW_METADATA["upstartclaw-core-setup"].requirement, "optional");
  assert.equal(TERMINAL_PAIR_INFO.requirement, "required");
});

test("the gh-auth remedy is the guide link until repository-clone is on, then a one-click sign-in", () => {
  for (const platform of PLATFORMS) {
    const ghAuth = SETUP_DEPENDENCY_INFO["gh-auth"];
    const off = setupRemedy(ghAuth, platform, () => false);
    assert.equal(off, ghAuth.remedies[platform], platform);
    assert.equal(off.kind, "link", platform);
    assert.equal(setupRemedy(ghAuth, platform), off, "no flag reader means no flag is on");
    const on = setupRemedy(ghAuth, platform, (flag) => flag === "repository-clone");
    assert.equal(on, GH_AUTH_SIGN_IN_REMEDY, platform);
    assert.deepEqual(on.kind === "command" && [on.purpose, on.argv], ["sign-in", ["gh", "auth", "login", "--web", "--hostname", "github.com"]]);
    // Only gh-auth follows the flag.
    for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
      const info = SETUP_DEPENDENCY_INFO[id];
      if (id !== "gh-auth") assert.equal(setupRemedy(info, platform, () => true), info.remedies[platform], id);
    }
  }
});

test("a Setup reading is stamped with repository-clone, so a flag switch makes the dashboard re-read", () => {
  assert.ok(SETUP_FLAG_INPUTS.includes("repository-clone"));
  assert.equal(setupReadingFlags(() => false), undefined);
  const on = setupReadingFlags((flag) => flag === "repository-clone");
  assert.equal(on, setupFlagsKey((flag) => flag === "repository-clone"));
  assert.notEqual(on, setupFlagsKey(() => false));
});
