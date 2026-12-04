import { describe, expect, test } from "bun:test";

import { CONFIGURE_KINDS, editConfigPrompt, newConfigPrompt } from "./configure-prompts";

describe("newConfigPrompt", () => {
  test("the agent prompt asks what to build, names the config path, and asks for a change request", () => {
    const prompt = newConfigPrompt("agent");
    expect(prompt.startsWith("I want to configure a new agent for this project.")).toBe(true);
    expect(prompt).toContain("`agents/<name>.md`");
    expect(prompt).toContain("`prompt_file: agents/<name>.md`");
    // `primary: true` is the one visibility switch; the deprecated `mode` is never taught.
    expect(prompt).toContain("`primary: true`");
    expect(prompt).not.toContain("mode");
    expect(prompt).toContain("open a change request");
  });

  test("the command prompt puts the command where pi reads it, never in OpenCode's folder", () => {
    const prompt = newConfigPrompt("command");
    expect(prompt).toContain("`commands:` in `kortix.yaml`");
    expect(prompt).toContain('`agents.<name>.commands`');
    expect(prompt).not.toContain("opencode");
  });

  test("every kind has its own non-empty prompt", () => {
    const prompts = CONFIGURE_KINDS.map((kind) => newConfigPrompt(kind));
    for (const prompt of prompts) expect(prompt.length).toBeGreaterThan(0);
    expect(new Set(prompts).size).toBe(CONFIGURE_KINDS.length);
  });
});

// KRTX-5328: the web opens these in a composer and selects the first [placeholder].
describe("composer placeholders", () => {
  const placeholder = /\[[^\]\n]+\]/;

  test("every kind the web opens in the composer has one; the agent prompt mobile sends as is has none", () => {
    for (const kind of CONFIGURE_KINDS) {
      expect(placeholder.test(newConfigPrompt(kind))).toBe(kind !== "agent");
    }
  });

  test("an edit prompt names the resource and its config path, then the part to fill in", () => {
    const prompt = editConfigPrompt("skill", "notes", "skills/notes/SKILL.md");
    expect(prompt).toContain('the "notes" skill (its config lives at `skills/notes/SKILL.md`)');
    expect(prompt.match(placeholder)?.[0]).toBe("[describe the change]");
    expect(prompt).toContain("open a change request");
  });
});
