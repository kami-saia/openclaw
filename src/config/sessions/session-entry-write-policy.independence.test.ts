import { describe, expect, test } from "vitest";
import { applySessionEntryWritePolicy } from "./session-entry-write-policy.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

const key = "agent:main:dashboard:legacy";
const previous: SessionEntry = {
  sessionId: "s1",
  updatedAt: 1,
  createdVia: "spawn",
  spawnedBy: "agent:main:main",
  spawnDepth: 1,
};

function write(entry: SessionEntry, options: { independenceMutation?: boolean }, sessionKey = key) {
  return applySessionEntryWritePolicy("main", sessionKey, entry, { ...entry }, previous, options)
    .entry;
}

describe("independence write policy", () => {
  test("ordinary writes cannot mint independence", () => {
    expect(write({ ...previous, createdIndependently: true }, {})).not.toHaveProperty(
      "createdIndependently",
      true,
    );
  });

  test("the explicit migration adds the stamp and keeps the rest of the creation stamp", () => {
    const next = write(
      { ...previous, createdVia: "operator", createdIndependently: true },
      {
        independenceMutation: true,
      },
    );
    expect(next).toMatchObject({ createdIndependently: true, createdVia: "spawn" });
  });

  test("never stamps hidden subagent keys", () => {
    expect(
      write(
        { ...previous, createdIndependently: true },
        { independenceMutation: true },
        "agent:main:subagent:x",
      ),
    ).not.toHaveProperty("createdIndependently", true);
  });

  test("once set, ordinary writes cannot clear it", () => {
    const stamped = { ...previous, createdIndependently: true as const };
    const next = applySessionEntryWritePolicy(
      "main",
      key,
      { ...previous },
      { ...previous },
      stamped,
      {},
    ).entry;
    expect(next.createdIndependently).toBe(true);
  });
});
