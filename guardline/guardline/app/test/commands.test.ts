import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCommand } from "../src/agent/commands.js";

test("parses guardian commands", () => {
  assert.deepEqual(parseCommand("trust"), { kind: "trust", phone: undefined });
  assert.deepEqual(parseCommand("BLOCK 9123 4567"), { kind: "block", phone: "+6591234567" });
  assert.deepEqual(parseCommand("Block +1 (415) 555-0100"), { kind: "block", phone: "+14155550100" });
  assert.deepEqual(parseCommand("remove +6591234567"), { kind: "remove", phone: "+6591234567" });
  assert.equal(parseCommand("details please").kind, "details");
  assert.equal(parseCommand("Pause").kind, "pause");
  assert.equal(parseCommand("resume").kind, "resume");
  assert.equal(parseCommand("help!").kind, "help");
  assert.equal(parseCommand("hello there").kind, "unknown");
  assert.equal(parseCommand("remove").kind, "unknown");
});
