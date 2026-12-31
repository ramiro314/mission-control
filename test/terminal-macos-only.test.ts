import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EMULATOR_IDS, MULTIPLEXER_IDS } from "../src/shared/terminal.ts";
import {
  GHOSTTY_BIN,
  ITERM_BIN,
  MACOS_ONLY_REASON,
  WEZTERM_BIN,
  binUnsupportedReason,
} from "../src/server/terminal/bin.ts";
import { CMUX_BIN } from "../src/server/terminal/cmux.ts";
import { launchHome, type HomeDeps } from "../src/server/terminal/home.ts";
import { EMULATORS, MULTIPLEXERS, automaticFocusEmulator } from "../src/server/terminal/registry.ts";
import { ghosttyEmulator } from "../src/server/terminal/ghostty.ts";
import { terminalPreviewOff } from "../src/server/terminal/previews.ts";
import { terminalTargetViews } from "../src/server/terminal/targets.ts";
import { setupServiceStarters, startSetupService } from "../src/server/setup/service.ts";
import type { BinSpec } from "../src/server/terminal/types.ts";
import { tempDir, testTempRoot } from "./temp-root.mjs";

// iTerm2 is driven through Apple Events and cmux is a macOS app, so off macOS both say so
// instead of reading "not installed", and nothing recommends or starts them. Ghostty is
// supported on both platforms and carries no reason. Every case runs on an injected
// platform, so ubuntu CI pins macOS too.

const PLATFORMS = ["darwin", "linux"] as const;

function onPlatform(platform: NodeJS.Platform): (spec: BinSpec) => string | null {
  return (spec) => binUnsupportedReason(spec, platform);
}

test("iTerm2 and cmux require macOS; Ghostty and WezTerm carry no reason on either platform", () => {
  for (const spec of [ITERM_BIN, CMUX_BIN]) {
    assert.equal(binUnsupportedReason(spec, "darwin"), null);
    assert.equal(binUnsupportedReason(spec, "linux"), MACOS_ONLY_REASON);
  }
  for (const platform of PLATFORMS) {
    assert.equal(binUnsupportedReason(GHOSTTY_BIN, platform), null);
    assert.equal(binUnsupportedReason(WEZTERM_BIN, platform), null);
  }
  assert.equal(MACOS_ONLY_REASON, "requires macOS");
});

test("an operator override that resolves is taken on trust off macOS; one naming nothing is not", () => {
  // The e2e suite drives its fake cmux on Linux CI through exactly this override.
  try {
    process.env.MISSION_CMUX_BIN = process.execPath;
    assert.equal(binUnsupportedReason(CMUX_BIN, "linux"), null);
    process.env.MISSION_CMUX_BIN = join(testTempRoot(), "mission-no-such-cmux");
    assert.equal(binUnsupportedReason(CMUX_BIN, "linux"), MACOS_ONLY_REASON);
  } finally {
    delete process.env.MISSION_CMUX_BIN;
  }
});

test("terminal pickers keep the fixed list and disable iTerm2 and cmux with the reason on Linux only", () => {
  for (const platform of PLATFORMS) {
    const views = terminalTargetViews({
      multiplexers: MULTIPLEXERS,
      emulators: EMULATORS,
      installed: () => false,
      unsupported: onPlatform(platform),
      launchId: () => "abc123",
      focusEmulator: automaticFocusEmulator,
    });
    const unavailable = Object.fromEntries(views.map((view) => [view.id, view.unavailable]));
    // Fixed, except the Linux default terminal, which macOS does not list at all. Upstream's
    // macOS Terminal is always listed since its preview flag was retired (2026-12-02 sync).
    // A backend still behind its preview flag (upstream's Herdr Desktop) is absent while off.
    const listed = EMULATOR_IDS.filter((id) => platform !== "darwin" || id !== "xdg-terminal");
    const muxes = MULTIPLEXER_IDS.filter((id) => !terminalPreviewOff(id));
    assert.deepEqual(views.map((view) => view.id), [...muxes, ...listed]);
    if (platform === "darwin") {
      assert.equal(unavailable.iterm, "iTerm2 is not installed");
      assert.equal(unavailable.cmux, "cmux is not installed");
    } else {
      assert.equal(unavailable.iterm, MACOS_ONLY_REASON);
      assert.equal(unavailable.cmux, MACOS_ONLY_REASON);
      assert.ok(unavailable["macos-terminal"], "macOS Terminal is listed but never offered off macOS");
    }
    assert.equal(unavailable.ghostty, "Ghostty is not installed");
  }
});

test("the dispatch error recommends only backends this platform can run", async () => {
  const errors: Record<string, string | undefined> = {};
  for (const platform of PLATFORMS) {
    const deps: HomeDeps = {
      multiplexers: MULTIPLEXERS,
      // Ghostty is chosen by platform, so each pass gets that platform's adapter.
      emulators: { ...EMULATORS, ghostty: ghosttyEmulator(undefined, platform) },
      installed: () => false,
      unsupported: onPlatform(platform),
      focusEmulator: automaticFocusEmulator,
    };
    const result = await launchHome({ name: "api", cwd: "/tmp", argv: ["true"], sidePane: false }, deps);
    errors[platform] = result.ok ? undefined : result.error;
  }
  assert.equal(
    errors.darwin,
    "no terminal backend can host a dispatched agent - install one of tmux, herdr, cmux, wezterm, ghostty, iterm",
  );
  assert.equal(
    errors.linux,
    // The Linux Ghostty only shows multiplexer sessions, so it is no agent's home to recommend.
    "no terminal backend can host a dispatched agent - install one of tmux, herdr, wezterm",
  );
});

test("both real cmux setup services are refused off macOS before they run", async () => {
  // A temp config path, so the socket-control repair writing for real would show up here and
  // nowhere else. `cmux-app` would answer with cmuxAppStart's own sentence, never this one.
  const dir = tempDir("mission-cmux-config-");
  const configPath = join(dir, "cmux.json");
  try {
    process.env.MISSION_CMUX_CONFIG_PATH = configPath;
    delete process.env.MISSION_CMUX_BIN;
    delete process.env.CMUX_BIN;
    const linux = setupServiceStarters("linux");
    for (const service of ["cmux-app", "cmux-socket-control"] as const) {
      const response = await startSetupService(service, linux);
      assert.equal(response.status, 409);
      assert.equal(response.body.outcome, "refused");
      assert.equal(response.body.detail, "cmux requires macOS");
    }
    assert.equal(existsSync(configPath), false);

    // On macOS the same starter reaches the real config write.
    const darwin = await startSetupService("cmux-socket-control", setupServiceStarters("darwin"));
    assert.equal(darwin.status, 200);
    assert.equal(existsSync(configPath), true);
  } finally {
    delete process.env.MISSION_CMUX_CONFIG_PATH;
    rmSync(dir, { recursive: true, force: true });
  }
});
