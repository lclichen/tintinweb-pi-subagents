import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { locateAgentFile } from "../src/agent-file-toggle.js";
import { readSessionBundleContext } from "../src/bundle-context.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { preloadSkills } from "../src/skill-loader.js";

function writeAgentMd(dir: string, filename: string, description: string): string {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${filename}.md`);
  writeFileSync(filePath, `---\ndescription: ${description}\ntools: read\n---\n${description}\n`);
  return filePath;
}

function writeSkillMd(dir: string, name: string, content: string, nested = false): string {
  if (nested) {
    const skillDir = join(dir, name);
    mkdirSync(skillDir, { recursive: true });
    const filePath = join(skillDir, "SKILL.md");
    writeFileSync(filePath, content);
    return filePath;
  }
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${name}.md`);
  writeFileSync(filePath, content);
  return filePath;
}

describe("readSessionBundleContext", () => {
  afterEach(() => {
    delete (globalThis as any).__piWebSessionBundleContext;
  });

  it("returns undefined when no hook is installed, sessionId is empty, or hook is non-function", () => {
    expect(readSessionBundleContext("sess-1")).toBeUndefined();
    (globalThis as any).__piWebSessionBundleContext = "not-a-fn";
    expect(readSessionBundleContext("sess-1")).toBeUndefined();
    (globalThis as any).__piWebSessionBundleContext = () => ({
      agentDirs: ["/abs/agents"],
      trusted: true,
    });
    expect(readSessionBundleContext(undefined)).toBeUndefined();
    expect(readSessionBundleContext(null)).toBeUndefined();
    expect(readSessionBundleContext("")).toBeUndefined();
  });

  it("degrades safely when the hook throws, returns non-object, or marks project untrusted", () => {
    (globalThis as any).__piWebSessionBundleContext = () => {
      throw new Error("boom");
    };
    expect(readSessionBundleContext("sess-1")).toBeUndefined();

    (globalThis as any).__piWebSessionBundleContext = () => null;
    expect(readSessionBundleContext("sess-1")).toBeUndefined();

    (globalThis as any).__piWebSessionBundleContext = () => ({
      agentDirs: ["/abs/a"],
      skillDirs: ["/abs/s"],
      extensionPaths: ["/abs/e.ts"],
      trusted: false,
    });
    expect(readSessionBundleContext("sess-1")).toBeUndefined();
  });

  it("filters relative/empty/non-string paths, deduplicates, preserves order, and drops all-empty snapshots", () => {
    (globalThis as any).__piWebSessionBundleContext = () => ({
      agentDirs: ["relative/dir", "", "  ", 42],
      skillDirs: ["./local"],
      extensionPaths: ["../escape.ts"],
      trusted: true,
    });
    expect(readSessionBundleContext("sess-1")).toBeUndefined();

    const dirA = join(tmpdir(), "slot-a", ".pi", "agents");
    const dirB = join(tmpdir(), "slot-b", ".pi", "agents");
    const skillB = join(tmpdir(), "slot-b", ".pi", "skills");
    const extA = join(tmpdir(), "slot-a", ".pi", "extensions", "tool.ts");
    (globalThis as any).__piWebSessionBundleContext = (sid: string) =>
      sid === "sess-1"
        ? {
            agentDirs: [` ${dirA} `, dirB, dirA, "relative/ignored"],
            skillDirs: [skillB],
            extensionPaths: [extA, extA],
            trusted: true,
          }
        : undefined;

    expect(readSessionBundleContext("sess-1")).toEqual({
      agentDirs: [dirA, dirB],
      skillDirs: [skillB],
      extensionPaths: [extA],
    });
    expect(readSessionBundleContext("other")).toBeUndefined();
  });
});

describe("bundle slot discovery precedence", () => {
  let root: string;
  let cwd: string;
  let agentDir: string;
  let prevAgentDir: string | undefined;
  let prevHome: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-bundle-"));
    cwd = join(root, "project");
    agentDir = join(root, "agent-dir");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = root;
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(root, { recursive: true, force: true });
  });

  it("loadCustomAgents layers global < slot A < slot B < workspace < project root", () => {
    const slotADir = join(cwd, ".pi", "bundles", "alpha", ".pi", "agents");
    const slotBDir = join(cwd, ".pi", "bundles", "beta", ".pi", "agents");
    const missingDir = join(cwd, ".pi", "bundles", "gone", ".pi", "agents");

    writeAgentMd(join(agentDir, "agents"), "shared", "from-global");
    writeAgentMd(join(agentDir, "agents"), "slot-vs-global", "from-global");
    writeAgentMd(slotADir, "slot-only", "from-slot-a");
    writeAgentMd(slotADir, "slot-vs-global", "from-slot-a");
    writeAgentMd(slotADir, "slot-clash", "from-slot-a");
    writeAgentMd(slotADir, "ws-wins", "from-slot-a");
    writeAgentMd(slotADir, "proj-wins", "from-slot-a");

    writeAgentMd(slotBDir, "slot-clash", "from-slot-b");
    writeAgentMd(join(cwd, ".agents", "agents"), "ws-wins", "from-workspace");
    writeAgentMd(join(cwd, ".pi", "agents"), "proj-wins", "from-project");

    const agents = loadCustomAgents(cwd, false, {
      bundleAgentDirs: [slotADir, missingDir, slotBDir],
    });

    expect(agents.get("shared")?.description).toBe("from-global");
    expect(agents.get("slot-only")?.description).toBe("from-slot-a");
    expect(agents.get("slot-only")?.source).toBe("project");
    expect(agents.get("slot-only")?.sourcePath).toBe(join(slotADir, "slot-only.md"));
    expect(agents.get("slot-vs-global")?.description).toBe("from-slot-a");
    expect(agents.get("slot-clash")?.description).toBe("from-slot-b");
    expect(agents.get("ws-wins")?.description).toBe("from-workspace");
    expect(agents.get("proj-wins")?.description).toBe("from-project");
  });

  it("preloadSkills layers project root > slot B (first) > slot A > global", () => {
    const slotASkills = join(cwd, ".pi", "bundles", "alpha", ".pi", "skills");
    const slotBSkills = join(cwd, ".pi", "bundles", "beta", ".pi", "skills");

    writeSkillMd(join(agentDir, "skills"), "slot-over-global", "global-body");
    writeSkillMd(slotASkills, "slot-over-global", "slot-a-body");
    writeSkillMd(slotASkills, "slot-order", "slot-a-order");
    writeSkillMd(slotBSkills, "slot-order", "slot-b-order", true);
    writeSkillMd(slotBSkills, "proj-over-slot", "slot-b-proj");
    writeSkillMd(join(cwd, ".pi", "skills"), "proj-over-slot", "project-body");

    const loaded = preloadSkills(["slot-over-global", "slot-order", "proj-over-slot"], cwd, {
      // Descending priority (highest-order slot first), matching pi-web's hook.
      bundleSkillDirs: [slotBSkills, slotASkills],
    });

    expect(loaded).toEqual([
      { name: "slot-over-global", content: "slot-a-body" },
      { name: "slot-order", content: "slot-b-order" },
      { name: "proj-over-slot", content: "project-body" },
    ]);
  });

  it("locateAgentFile classifies bundle-slot agent files as read-only 'bundle' location", () => {
    const slotFile = writeAgentMd(join(cwd, ".pi", "bundles", "alpha", ".pi", "agents"), "reviewer", "from-slot");
    const projFile = writeAgentMd(join(cwd, ".pi", "agents"), "local", "from-project");
    const wsFile = writeAgentMd(join(cwd, ".agents", "agents"), "shared", "from-workspace");

    expect(locateAgentFile("reviewer", slotFile, cwd)).toEqual({ path: slotFile, location: "bundle" });
    // Even if cwd doesn't match (embedded host fallback), bundle path structure is still detected.
    expect(locateAgentFile("reviewer", slotFile, root)).toEqual({ path: slotFile, location: "bundle" });
    expect(locateAgentFile("local", projFile, cwd)).toEqual({ path: projFile, location: "project" });
    expect(locateAgentFile("shared", wsFile, cwd)).toEqual({ path: wsFile, location: "workspace" });
  });
});
