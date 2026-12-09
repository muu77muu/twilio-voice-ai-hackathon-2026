import { test } from "node:test";
import assert from "node:assert/strict";
import { PRIVILEGED, parseCommand } from "../src/agent/commands.js";

test("parses guardian commands and trailing 6-digit PINs", () => {
  assert.deepEqual(parseCommand("trust"), { kind: "trust", phone: undefined, pin: undefined });
  assert.deepEqual(parseCommand("BLOCK 482193"), { kind: "block", phone: undefined, pin: "482193" });
  assert.deepEqual(parseCommand("BLOCK 9123 4567 482193"), { kind: "block", phone: "+6591234567", pin: "482193" });
  assert.deepEqual(parseCommand("BLOCK 9123 4567"), { kind: "block", phone: "+6591234567", pin: undefined });
  assert.deepEqual(parseCommand("Block +1 (415) 555-0100 482193"), { kind: "block", phone: "+14155550100", pin: "482193" });
  assert.deepEqual(parseCommand("remove +6591234567 482193"), { kind: "remove", phone: "+6591234567", pin: "482193" });
  assert.deepEqual(parseCommand("pause 482193"), { kind: "pause", pin: "482193" });
  assert.equal(parseCommand("details please").kind, "details");
  assert.equal(parseCommand("help!").kind, "help");
  assert.equal(parseCommand("hello there").kind, "unknown");
  assert.equal(parseCommand("remove").kind, "unknown");
});

test("privileged commands are the ones that change protection", () => {
  for (const k of ["trust", "block", "remove", "pause", "resume"] as const) assert.ok(PRIVILEGED.has(k));
  for (const k of ["help", "status", "details"] as const) assert.ok(!PRIVILEGED.has(k));
});
