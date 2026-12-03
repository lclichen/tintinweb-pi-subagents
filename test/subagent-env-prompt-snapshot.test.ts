import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  getAgentDir: vi.fn(() => join(tmpdir(), "pi-subagents-env-snap-agent-dir")),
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
  return {
    messages: [],
    agent: { state: { messages: [] } },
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
      runtime: { registeredTools: new Map() },
    },
  };
}

function makeRegistryWith(overrides: Partial<AgentConfig>): Map<string, AgentConfig> {
  const custom = new Map<string, AgentConfig>();
  custom.set("env-worker", {
    name: "env-worker",
    description: "worker",
    builtinToolNames: ["read"],
    extensions: true,
    skills: false,
    systemPrompt: "You are env-worker.",
    promptMode: "replace",
    inheritContext: false,
    runInBackground: false,
    isolated: false,
    source: "project",
    ...overrides,
  });
  return buildAgentRegistry(custom);
}

function makeCtx(cwd: string, sessionId: string) {
  return {
    cwd,
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: { getSessionId: vi.fn(() => sessionId), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent prompt"),
  } as any;
}

describe("subagent host inline extensions & system prompt snapshot", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "subagent-env-snap-"));
    mkdirSync(root, { recursive: true });
    defaultResourceLoaderCtor.mockReset();
    createAgentSession.mockReset();
    createAgentSession.mockImplementation(async () => ({ session: makeFakeSession() }));
    loaderExtensionsRef.current = { extensions: [], errors: [], runtime: {} };
  });

  afterEach(() => {
    delete (globalThis as any).__piWebChildExtensions;
    rmSync(root, { recursive: true, force: true });
  });

  it("preserves <inline:> host extensions (relay/environment-info/snapshot) across extensions allowlist overrides", async () => {
    loaderExtensionsRef.current = {
      extensions: [
        { path: join(root, ".pi", "extensions", "allowed-ext.ts"), tools: new Map() },
        { path: join(root, ".pi", "extensions", "blocked-ext.ts"), tools: new Map() },
        { path: "<inline:relay-tools>", tools: new Map() },
        { path: "<inline:environment-info>", tools: new Map() },
        { path: "<inline:pi-subagents-prompt-snapshot>", tools: new Map() },
      ],
      errors: [],
      runtime: {},
    };

    await runAgent(makeCtx(root, "parent-1"), "env-worker", "go", {
      pi: {} as any,
      registry: makeRegistryWith({ extensions: ["allowed-ext"] }),
    });

    const surviving = loaderExtensionsRef.current.extensions.map((e) => e.path);
    expect(surviving).toContain(join(root, ".pi", "extensions", "allowed-ext.ts"));
    expect(surviving).not.toContain(join(root, ".pi", "extensions", "blocked-ext.ts"));
    expect(surviving).toContain("<inline:relay-tools>");
    expect(surviving).toContain("<inline:environment-info>");
    expect(surviving).toContain("<inline:pi-subagents-prompt-snapshot>");
  });

  it("falls back to rootSessionId for __piWebChildExtensions when spawned from a nested child session", async () => {
    const fakeEnvFactory = vi.fn();
    (globalThis as any).__piWebChildExtensions = (sid: string) =>
      sid === "root-sess-1" ? [fakeEnvFactory] : undefined;

    await runAgent(makeCtx(root, "unregistered-child-sess"), "env-worker", "nested", {
      pi: {} as any,
      registry: makeRegistryWith({ extensions: false }),
      rootSessionId: "root-sess-1",
    });

    const opts = defaultResourceLoaderCtor.mock.calls.at(-1)?.[0];
    expect(Array.isArray(opts.extensionFactories)).toBe(true);
    expect(opts.extensionFactories[0]).toBe(fakeEnvFactory);
    expect(opts.extensionFactories.at(-1)?.name).toBe("pi-subagents-prompt-snapshot");
  });

  it("appends trailing prompt-snapshot extension that records deduplicated pi-web:system-prompt-snapshot entries", async () => {
    const envFactory = (extApi: any) => {
      extApi.on("before_agent_start", (event: any) => ({
        systemPrompt: `${event.systemPrompt}\n<!--PI_WEB_ENV_BEGIN-->\nlocal-machine\n<!--PI_WEB_ENV_END-->`,
      }));
    };
    (globalThis as any).__piWebChildExtensions = () => [envFactory];

    await runAgent(makeCtx(root, "root-sess-1"), "env-worker", "run", {
      pi: {} as any,
      registry: makeRegistryWith({ extensions: false }),
    });

    const opts = defaultResourceLoaderCtor.mock.calls.at(-1)?.[0];
    const factories = opts.extensionFactories as Array<any>;
    expect(factories).toHaveLength(2);
    expect(factories[1].name).toBe("pi-subagents-prompt-snapshot");

    // Simulate SDK chained before_agent_start execution across extensionFactories.
    const handlers: Array<(ev: any) => any> = [];
    const appended: Array<{ customType: string; data: any }> = [];
    const fakeExtApi = {
      on: (event: string, fn: any) => {
        if (event === "before_agent_start") handlers.push(fn);
      },
      appendEntry: (customType: string, data: any) => {
        appended.push({ customType, data });
      },
    };
    for (const item of factories) {
      if (typeof item === "function") item(fakeExtApi);
      else item.factory(fakeExtApi);
    }

    const runTurn = (base: string) => {
      let current = base;
      for (const h of handlers) {
        const res = h({ systemPrompt: current });
        if (res?.systemPrompt) current = res.systemPrompt;
      }
      return current;
    };

    const p1 = runTurn("You are env-worker.");
    expect(p1).toContain("<!--PI_WEB_ENV_BEGIN-->");
    expect(appended).toHaveLength(1);
    expect(appended[0].customType).toBe("pi-web:system-prompt-snapshot");
    expect(appended[0].data.source).toBe("subagent");
    expect(appended[0].data.agentType).toBe("env-worker");
    expect(appended[0].data.systemPrompt).toBe(p1);

    // Same prompt on turn 2 -> deduplicated (no second entry).
    runTurn("You are env-worker.");
    expect(appended).toHaveLength(1);

    // Changed prompt on turn 3 -> records updated snapshot.
    runTurn("You are env-worker v2.");
    expect(appended).toHaveLength(2);
    expect(appended[1].data.systemPrompt).toContain("You are env-worker v2.");
  });
});
