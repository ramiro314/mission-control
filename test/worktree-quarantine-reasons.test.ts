import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { lockCausedQuarantine } from "../src/server/worktrees/index-lock.ts";
import {
  clearableQuarantineReason,
  INTERRUPTED_FORGET,
  isObservationFailure,
  OBSERVATION_FAILURE,
  OBSERVATION_FAILURE_REASONS,
  ORPHANED_SLOT_REASON,
  REGISTRATION_OR_IDENTITY,
  REGISTRATION_OR_IDENTITY_REASONS,
  registrationOrIdentityQuarantine,
  registrationRepairQuarantine,
  REMOVAL_UNFINISHED,
  RESERVATION_NOT_HANDED_BACK,
  splitObservationFailure,
  withObservationFailure,
  withoutObservationFailure,
} from "../src/server/worktrees/quarantine-reasons.ts";

test("every reason this build writes for a failed read is in the one set", () => {
  for (const label of Object.values(OBSERVATION_FAILURE)) assert.ok(OBSERVATION_FAILURE_REASONS.has(label), label);
});

test("the reasons older builds quarantined with for a failed read qualify without a migration", () => {
  for (const reason of [
    "slot Git state is unknown",
    "slot process occupancy is unknown",
    "slot occupancy is unknown",
    "slot Git state could not be inspected",
    "Git registrations could not be read",
    "last-released domain ownership is unknown",
    "last-released domain ownership could not be read",
    "leased domain ownership is unknown",
    "slot occupancy became unknown before reset",
    "slot occupancy became unknown before it was warmed",
    "slot occupancy became unknown before it was seeded from",
    "Git worktree registrations are unknown: git worktree list failed: exit 1",
  ]) assert.equal(isObservationFailure(reason), true, reason);
});

test("a proven fault, or a reason that mixed one in, is not an observation failure", () => {
  for (const reason of [
    null,
    "available slot is occupied or dirty",
    "available slot is dirty",
    "slot Git registration is bare, locked, or prunable",
    "pool marker is missing, unreadable, or belongs to another pool",
    "return reset failed",
    "native worktree materialization outcome is unknown",
    RESERVATION_NOT_HANDED_BACK,
    "slot Git state is unknown, really",
  ]) assert.equal(isObservationFailure(reason), false, String(reason));
});

test("the failed-read note sits in front of a quarantine's detail, is replaced in place, and clears to it", () => {
  const detail = "git checkout failed: fatal: Unable to create '/x/index.lock': File exists.";
  const noted = withObservationFailure(detail, "slot Git state is unknown (git status timed out after 15 s)");
  assert.equal(noted, `Last observation failed: slot Git state is unknown (git status timed out after 15 s)\n${detail}`);
  assert.deepEqual(splitObservationFailure(noted), {
    failure: "slot Git state is unknown (git status timed out after 15 s)",
    rest: detail,
  });
  assert.equal(lockCausedQuarantine(noted), true, "a lock-caused quarantine is still recognized under the note");
  const replaced = withObservationFailure(noted, "slot process occupancy is unknown\n(lsof timed out)");
  assert.equal(replaced, `Last observation failed: slot process occupancy is unknown (lsof timed out)\n${detail}`);
  assert.equal(withoutObservationFailure(replaced), detail);
  assert.equal(withoutObservationFailure(withObservationFailure(null, "x")), null);
  assert.equal(withoutObservationFailure(detail), detail);
  assert.deepEqual(splitObservationFailure(null), { failure: null, rest: null });
});

test("a registration or identity reason is never one automatic recovery may clear, suffixed or not", () => {
  for (const reason of REGISTRATION_OR_IDENTITY_REASONS) {
    assert.equal(clearableQuarantineReason(reason), false, reason);
    assert.equal(registrationOrIdentityQuarantine(reason), true, reason);
    assert.equal(registrationOrIdentityQuarantine(`${reason}: cause`), true, reason);
  }
  assert.equal(registrationOrIdentityQuarantine("slot Git state is unknown"), false);
  assert.equal(registrationOrIdentityQuarantine("return reset failed"), false);
  assert.equal(registrationOrIdentityQuarantine(null), false);
});

test("every registration or identity reason this build writes is in the one set", () => {
  for (const label of Object.values(REGISTRATION_OR_IDENTITY)) {
    assert.ok(REGISTRATION_OR_IDENTITY_REASONS.has(label), label);
  }
});

/**
 * Every other literal reason the manager quarantines with, each classified by being listed
 * here: a reset or proof that failed, an interrupted transition, or a dirty slot. None of them
 * is a registration or identity fault, so Git's lock text may still make one a candidate.
 */
const OTHER_QUARANTINE_REASONS = new Set([
  "Warm reset failed",
  "an interrupted warm lease could not be returned",
  "an available slot has process occupancy",
  "available slot is occupied or dirty",
  "available slot has dirty or untracked work",
  "dependency claim state could not be recorded",
  "interrupted return did not reach its requested exact HEAD",
  "return reset failed",
  "return verification failed",
  "startup found an interrupted provisioning intent",
  "warmed slot verification failed",
  // Upstream's `observation` quarantines (#1475): the confirming read of a HEAD mismatch failed
  // or disagreed, which proves nothing about the slot, so automatic recovery may judge them.
  "available slot HEAD mismatch could not be confirmed",
  "available slot HEAD observations disagree",
  // Upstream's `transition` quarantines of an orphaned slot's Destroy (#1517) that stopped
  // before the slot was proven gone.
  "orphaned slot changed before its removal",
  "orphaned slot was occupied before its removal",
  "orphaned slot removal failed",
  "orphaned slot removal could not be verified",
  // Upstream's guarded return (#2002): an interrupted return found on a branch rather than at
  // its detached target, which proves nothing about the work and is never cleared unattended.
  "interrupted return is attached to a branch",
  "interrupted return is dirty",
  // Upstream's lease-owned slot state (#2121): the prepared-layer record failed to write, a
  // database transition like the dependency claim's, which proves nothing about the slot.
  "prepared layer state could not be recorded",
  // Upstream's lease-owned path (#2330) dropped the helper that wrote this reason as a failed
  // read when the inspection itself failed, so it is now always a `transition` quarantine of a
  // slot whose materialization was not proven.
  "materialized slot verification failed",
  // Upstream's orphaned slot Destroy (#1517) found its path was not the exact physical directory.
  "orphaned slot path is not its exact physical directory",
]);

test("Forget's write-ahead is a reason no pass may clear or repair", () => {
  assert.equal(clearableQuarantineReason(INTERRUPTED_FORGET), false);
  assert.equal(isObservationFailure(INTERRUPTED_FORGET), false);
  assert.equal(registrationRepairQuarantine(INTERRUPTED_FORGET), false);
});

test("an orphaned slot's release quarantine is one Repair answers, and no pass clears it as a failed read", () => {
  assert.equal(registrationRepairQuarantine(ORPHANED_SLOT_REASON), true);
  assert.equal(clearableQuarantineReason(ORPHANED_SLOT_REASON), false);
  assert.equal(isObservationFailure(ORPHANED_SLOT_REASON), false);
});

test("no quarantine reason in the manager escapes classification", () => {
  const source = readFileSync(new URL("../src/server/worktrees/manager.ts", import.meta.url), "utf8");
  const written = [
    ...source.matchAll(/\b(?:reject|refuse|failPool)\(\s*(?:"(?:state|observation|transition)",\s*)?"(?!(?:state|observation|transition)")([^"]+)"/g),
    // Upstream's quarantine category comes before the reason (#1475).
    ...source.matchAll(/this\.quarantine\(\s*\w+,\s*"(?:state|observation|transition)",\s*"([^"]+)"/g),
    // A reason the manager names through one of its own string constants (upstream moved
    // "startup found an interrupted provisioning intent" into one).
    ...[
      ...source.matchAll(/\b(?:reject|refuse|failPool)\(\s*(?:"(?:state|observation|transition)",\s*)?([A-Z][A-Z0-9_]*)\)/g),
      ...source.matchAll(/this\.quarantine\(\s*\w+,\s*"(?:state|observation|transition)",\s*([A-Z][A-Z0-9_]*)\)/g),
    ].flatMap((match) => {
      const declared = new RegExp(`^const ${match[1]} = "([^"]+)";$`, "m").exec(source);
      return declared ? [declared] : [];
    }),
  ].map((match) => match[1]!);
  assert.ok(written.length >= OTHER_QUARANTINE_REASONS.size, "the patterns still find the writers");
  // A registration, identity or unfinished-removal reason goes through the constants, so a
  // literal that is not listed above is a new reason nobody has decided about yet.
  for (const reason of written) assert.ok(OTHER_QUARANTINE_REASONS.has(reason), `unclassified: ${reason}`);
  for (const reason of OTHER_QUARANTINE_REASONS) assert.ok(written.includes(reason), `no longer written: ${reason}`);
  for (const [name, reason] of Object.entries(REMOVAL_UNFINISHED)) {
    assert.match(source, new RegExp(`(?:reject\\("\\w+", |this\\.quarantine\\(\\w+, "\\w+", )REMOVAL_UNFINISHED\\.${name}\\)`), `no longer written: ${name}`);
    assert.equal(registrationOrIdentityQuarantine(reason), false, reason);
  }
});
