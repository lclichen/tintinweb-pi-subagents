import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createAgentSession,
  defaultResourceLoaderCtor,
  loaderExtensionsRef,
  getAgentDir,
  sessionManagerInMemory,
  settingsManagerCreate,
} = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  defaultResourceLoaderCtor: vi.fn(),
  loaderExtensionsRef: {
    current: { extensions: [], errors: [], runtime: {} } as {
      extensions: Array<{ path: string; tools: Map<string, unknown> }>;
      errors: Array<{ path: string; error: string }>;
      runtime: Record<string, unknown>;
    },
  },
  getAgentDir: vi.fn(() => join(tmpdir(), "pi-subagents-mock-agent-dir")),
  sessionManagerInMemory: vi.fn(() => ({ kind: "memory-session-manager" })),
  settingsManagerCreate: vi.fn(() => ({ kind: "settings-manager", getSessionDir: () => undefined })),
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    createAgentSession,
    defineTool: (definition: unknown) => definition,
    DefaultResourceLoader: class {
      opts: any;
      constructor(options: any) {
        this.opts = options;
        defaultResourceLoaderCtor(options);
      }

      async reload() {
        if (this.opts.noExtensions) {
          loaderExtensionsRef.current = { extensions: [], errors: [], runtime: {} };
          return;
        }
        if (this.opts.extensionsOverride) {
          loaderExtensionsRef.current = this.opts.extensionsOverride(loaderExtensionsRef.current);
        }
      }

      getExtensions() {
        return loaderExtensionsRef.current;
      }
    },
    getAgentDir,
    SessionManager: {
      inMemory: sessionManagerInMemory,
      create: sessionManagerInMemory,
      open: sessionManagerInMemory,
    },
    SettingsManager: { create: settingsManagerCreate },
  };
});

vi.mock("../src/env.js", () => ({
  detectEnv: vi.fn(async () => ({ platform: "linux", cwd: "/mock", git: undefined })),
}));

import { runAgent } from "../src/agent-runner.js";
import { buildAgentRegistry } from "../src/agent-types.js";
import type { AgentConfig } from "../src/types.js";

function makeFakeSession() {
  const tools = new Map<string, any>();
  return {
    messages: [],
    agent: {
      state: { messages: [] },
    },
    model: undefined,
    sessionManager: { getSessionFile: () => undefined, getSessionId: () => "child-sess-1" },
    setSessionName: vi.fn(),
    bindExtensions: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    prompt: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
    dispose: vi.fn(),
    getAllTools: vi.fn(() => []),
    getActiveToolNames: vi.fn(() => ["read"]),
    setActiveToolsByName: vi.fn(),
    extensionRunner: {
      getAllRegisteredTools: vi.fn(() => []),
      runtime: { registeredTools: tools },
    },
  };
}

function makeRegistryWith(overrides: Partial<AgentConfig>): Map<string, AgentConfig> {
  const custom = new Map<string, AgentConfig>();
  custom.set("slot-worker", {
    name: "slot-worker",
    description: "worker",
    builtinToolNames: ["read"],
    extensions: true,
    skills: true,
    systemPrompt: "You are slot-worker.",
    promptMode: "replace",
    inheritContext: false,
    runInBackground: false,
    isolated: false,
    source: "project",
    ...overrides,
  });
  return buildAgentRegistry(custom);
}

function makeParentCtx(cwd: string, sessionId = "parent-sess-1") {
  return {
    cwd,
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: { getSessionId: vi.fn(() => sessionId), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent prompt"),
  } as any;
}

describe("runAgent bundle context integration", () => {
  let root: string;
  let slotSkillDir: string;
  let slotAgentDir: string;
  let slotExtAllow: string;
  let slotExtOther: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bundle-runner-"));
    slotSkillDir = join(root, ".pi", "bundles", "pack-a", ".pi", "skills");
    slotAgentDir = join(root, ".pi", "bundles", "pack-a", ".pi", "agents");
    slotExtAllow = join(root, ".pi", "bundles", "pack-a", ".pi", "extensions", "allowed-ext.ts");
    slotExtOther = join(root, ".pi", "bundles", "pack-a", ".pi", "extensions", "other-ext.ts");
    mkdirSync(slotSkillDir, { recursive: true });
    mkdirSync(slotAgentDir, { recursive: true });
    writeFileSync(join(slotSkillDir, "slot-skill.md"), "SLOT SKILL CONTENT");
    writeFileSync(
      join(slotAgentDir, "grandchild.md"),
      "---\ndescription: grandchild from slot\ntools: read\n---\nGrandchild prompt.\n",
    );

    defaultResourceLoaderCtor.mockReset();
    createAgentSession.mockReset();
    createAgentSession.mockImplementation(async () => ({ session: makeFakeSession() }));
    loaderExtensionsRef.current = {
      extensions: [
        { path: slotExtAllow, tools: new Map() },
        { path: slotExtOther, tools: new Map() },
      ],
      errors: [],
      runtime: {},
    };
    (globalThis as any).__piWebSessionBundleContext = (sid: string) =>
      sid === "parent-sess-1"
        ? {
            agentDirs: [slotAgentDir],
            skillDirs: [slotSkillDir],
            extensionPaths: [slotExtAllow, slotExtOther],
            trusted: true,
          }
        : undefined;
  });

  afterEach(() => {
    delete (globalThis as any).__piWebSessionBundleContext;
    rmSync(root, { recursive: true, force: true });
  });

  it("passes slot skillDirs and extensionPaths when skills=true and extensions=true", async () => {
    await runAgent(makeParentCtx(root), "slot-worker", "do work", {
      pi: {} as any,
      registry: makeRegistryWith({ skills: true, extensions: true }),
    });

    const opts = defaultResourceLoaderCtor.mock.calls.at(-1)?.[0];
    expect(opts.noSkills).toBe(false);
    expect(opts.additionalSkillPaths).toEqual([slotSkillDir]);
    expect(opts.noExtensions).toBe(false);
    expect(opts.additionalExtensionPaths).toEqual([slotExtAllow, slotExtOther]);
  });

  it("omits slot skillDirs and extensionPaths when skills=false / extensions=false / isolated=true", async () => {
    await runAgent(makeParentCtx(root), "slot-worker", "do work", {
      pi: {} as any,
      registry: makeRegistryWith({ skills: false, extensions: false }),
    });

    let opts = defaultResourceLoaderCtor.mock.calls.at(-1)?.[0];
    expect(opts.noSkills).toBe(true);
    expect(opts.additionalSkillPaths).toBeUndefined();
    expect(opts.noExtensions).toBe(true);
    expect(opts.additionalExtensionPaths).toBeUndefined();

    await runAgent(makeParentCtx(root), "slot-worker", "do work", {
      pi: {} as any,
      registry: makeRegistryWith({ skills: true, extensions: true }),
      isolated: true,
    });

    opts = defaultResourceLoaderCtor.mock.calls.at(-1)?.[0];
    expect(opts.noSkills).toBe(true);
    expect(opts.additionalSkillPaths).toBeUndefined();
    expect(opts.noExtensions).toBe(true);
    expect(opts.additionalExtensionPaths).toBeUndefined();
  });

  it("preloads named skills from bundle skillDirs and keeps additionalSkillPaths unset", async () => {
    await runAgent(makeParentCtx(root), "slot-worker", "do work", {
      pi: {} as any,
      registry: makeRegistryWith({ skills: ["slot-skill"], extensions: false }),
    });

    const opts = defaultResourceLoaderCtor.mock.calls.at(-1)?.[0];
    expect(opts.noSkills).toBe(true);
    expect(opts.additionalSkillPaths).toBeUndefined();
    expect(opts.systemPromptOverride()).toContain("SLOT SKILL CONTENT");
  });

  it("filters bundle extensionPaths through extensions allowlist override", async () => {
    await runAgent(makeParentCtx(root), "slot-worker", "do work", {
      pi: {} as any,
      registry: makeRegistryWith({ skills: false, extensions: ["allowed-ext"] }),
    });

    const opts = defaultResourceLoaderCtor.mock.calls.at(-1)?.[0];
    expect(opts.additionalExtensionPaths).toEqual([slotExtAllow, slotExtOther]);
    expect(loaderExtensionsRef.current.extensions.map((e) => e.path)).toEqual([slotExtAllow]);
  });

  it("threads explicit options.bundle to grandchildren and lets nested delegation discover slot agents", async () => {
    const childSpawn = vi.fn(() => "nested-1");
    const fakeManager: any = {
      spawn: childSpawn,
      spawnAndWait: vi.fn(async () => ({
        id: "nested-1",
        record: { id: "nested-1", status: "completed", result: "ok" },
      })),
      getRecord: vi.fn(),
      awaitStartup: vi.fn(async () => {}),
    };

    const explicitBundle = {
      agentDirs: [slotAgentDir],
      skillDirs: [slotSkillDir],
      extensionPaths: [slotExtAllow],
    };

    // Session id is NOT registered in the global hook (simulating a grandchild spawned by a child session).
    await runAgent(makeParentCtx(root, "unregistered-child-session"), "slot-worker", "delegate", {
      pi: {} as any,
      registry: makeRegistryWith({ skills: true, extensions: true, allowedSubagents: "all" }),
      bundle: explicitBundle,
      nestedRuntime: {
        manager: fakeManager,
        parentAgentId: "agent-1",
        depth: 1,
        maxSubagentDepth: 3,
      },
    });

    const loaderOpts = defaultResourceLoaderCtor.mock.calls.at(-1)?.[0];
    expect(loaderOpts.additionalSkillPaths).toEqual([slotSkillDir]);
    expect(loaderOpts.additionalExtensionPaths).toEqual([slotExtAllow]);

    const sessionOpts = createAgentSession.mock.calls.at(-1)?.[0];
    const nestedAgentTool = sessionOpts.customTools.find((t: any) => t.name === "Agent");
    expect(nestedAgentTool).toBeDefined();

    await nestedAgentTool.execute(
      "nested-tc-1",
      { prompt: "run grandchild", subagent_type: "grandchild", description: "nested" },
      undefined,
      undefined,
      makeParentCtx(root, "child-sess-1"),
    );

    expect(fakeManager.spawnAndWait).toHaveBeenCalledTimes(1);
    expect(fakeManager.spawnAndWait.mock.calls[0][2]).toBe("grandchild");
    expect(fakeManager.spawnAndWait.mock.calls[0][4].bundle).toEqual(explicitBundle);
  });
});
