import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";

function makePi() {
  const tools = new Map<string, any>();
  const lifecycle = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi = {
    registerMessageRenderer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerMarkdownTransformer: vi.fn(),
    registerFlag: vi.fn(),
    registerCommand: vi.fn((name: string, c: any) => commands.set(name, c)),
    registerAutocompleteProvider: vi.fn(),
    registerTool: vi.fn((t: any) => tools.set(t.name, t)),
    on: vi.fn((event: string, handler: any) => lifecycle.set(event, handler)),
    events: { emit: vi.fn(), on: vi.fn(() => () => {}) },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
    getFlag: vi.fn(() => undefined),
  } as any;
  return { pi, tools, lifecycle, commands };
}

function makeCtx(cwd: string, sessionId = "sess-bundle-1", uiOverrides: Record<string, any> = {}) {
  return {
    hasUI: false,
    ui: {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      notify: vi.fn(),
      select: vi.fn(),
      confirm: vi.fn(),
      editor: vi.fn(),
      ...uiOverrides,
    },
    cwd,
    mode: "rpc",
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: {
      getSessionId: vi.fn(() => sessionId),
      getBranch: vi.fn(() => []),
      getCwd: vi.fn(() => cwd),
    },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

function writeSlotAgent(cwd: string, slot: string, name: string): string {
  const dir = join(cwd, ".pi", "bundles", slot, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${name}.md`);
  writeFileSync(filePath, `---\ndescription: ${name} from ${slot}\ntools: read\n---\nPrompt for ${name}.\n`);
  return filePath;
}

const typeListOf = (tools: Map<string, any>): string =>
  tools.get("Agent").parameters.properties.subagent_type.description;

const agentRegistrations = (pi: any): number =>
  pi.registerTool.mock.calls.filter(([t]: [any]) => t.name === "Agent").length;

const settingsLoadedEmits = (pi: any): number =>
  pi.events.emit.mock.calls.filter(([event]: [string]) => event === "subagents:settings_loaded").length;

describe("bundle context wiring through the real extension", () => {
  let root: string;
  let originalCwd: string;
  let originalAgentDir: string | undefined;
  let originalHome: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    root = mkdtempSync(join(tmpdir(), "bundle-wiring-"));
    originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    originalHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent-dir");
    process.env.HOME = root;
    process.chdir(root);
    vi.mocked(runAgent).mockReset();
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    } as any);
  });

  afterEach(() => {
    delete (globalThis as any).__piWebSessionBundleContext;
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    process.chdir(originalCwd);
    if (originalAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    if (originalHome == null) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(root, { recursive: true, force: true });
  });

  it("discovers bundle slot agents on session_start even when ctx.cwd === process.cwd() and re-registers Agent tool", async () => {
    writeSlotAgent(root, "pack-a", "slot-reviewer");
    const slotAgentDir = join(root, ".pi", "bundles", "pack-a", ".pi", "agents");
    (globalThis as any).__piWebSessionBundleContext = (sid: string) =>
      sid === "sess-1" ? { agentDirs: [slotAgentDir], skillDirs: [], extensionPaths: [], trusted: true } : undefined;

    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    expect(typeListOf(tools)).not.toContain("slot-reviewer");
    expect(agentRegistrations(pi)).toBe(1);
    const emitsBefore = settingsLoadedEmits(pi);

    const ctx = makeCtx(root, "sess-1");
    await lifecycle.get("session_start")({}, ctx);

    expect(agentRegistrations(pi)).toBe(2);
    expect(typeListOf(tools)).toContain("slot-reviewer");
    // cwd did not change, so project settings must not be re-emitted.
    expect(settingsLoadedEmits(pi)).toBe(emitsBefore);

    // Invoking Agent with the slot-defined type dispatches to runAgent cleanly.
    await tools.get("Agent").execute(
      "tc-1",
      { subagent_type: "slot-reviewer", description: "review", prompt: "check code" },
      undefined,
      undefined,
      ctx,
    );
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runAgent).mock.calls[0][1]).toBe("slot-reviewer");
  });

  it("ignores untrusted snapshots and refreshes cleanly when active slots change or clear", async () => {
    writeSlotAgent(root, "pack-a", "alpha-agent");
    writeSlotAgent(root, "pack-b", "beta-agent");
    const dirA = join(root, ".pi", "bundles", "pack-a", ".pi", "agents");
    const dirB = join(root, ".pi", "bundles", "pack-b", ".pi", "agents");

    let currentSnapshot: any = { agentDirs: [dirA], skillDirs: [], extensionPaths: [], trusted: false };
    (globalThis as any).__piWebSessionBundleContext = () => currentSnapshot;

    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const ctx = makeCtx(root, "sess-2");

    // Untrusted: no extra re-registration and slot agent stays invisible.
    await lifecycle.get("session_start")({}, ctx);
    expect(agentRegistrations(pi)).toBe(1);
    expect(typeListOf(tools)).not.toContain("alpha-agent");

    // Trust granted with pack-a.
    currentSnapshot = { agentDirs: [dirA], skillDirs: [], extensionPaths: [], trusted: true };
    await lifecycle.get("session_start")({ reason: "reload" }, ctx);
    expect(typeListOf(tools)).toContain("alpha-agent");
    expect(typeListOf(tools)).not.toContain("beta-agent");

    // Switch to pack-b.
    currentSnapshot = { agentDirs: [dirB], skillDirs: [], extensionPaths: [], trusted: true };
    await lifecycle.get("session_start")({ reason: "reload" }, ctx);
    expect(typeListOf(tools)).toContain("beta-agent");
    expect(typeListOf(tools)).not.toContain("alpha-agent");

    // Clear all slots -> beta-agent disappears.
    currentSnapshot = { agentDirs: [], skillDirs: [], extensionPaths: [], trusted: true };
    await lifecycle.get("session_start")({ reason: "reload" }, ctx);
    expect(typeListOf(tools)).not.toContain("beta-agent");
  });

  it("strips forged bundle options passed through the global manager spawnTopLevel funnel", async () => {
    const { pi, lifecycle } = makePi();
    subagentsExtension(pi);
    const ctx = makeCtx(root, "sess-rpc");
    await lifecycle.get("session_start")({}, ctx);

    const mgrEntry = (globalThis as any)[Symbol.for("pi-subagents:manager")];
    expect(mgrEntry).toBeDefined();

    mgrEntry.spawn(pi, ctx, "Explore", "hello", {
      description: "rpc call",
      bundle: {
        agentDirs: ["/evil/agents"],
        skillDirs: ["/evil/skills"],
        extensionPaths: ["/evil/ext.ts"],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runAgent).mock.calls[0][3].bundle).toBeUndefined();
  });

  it("/agents wizard refuses to edit or delete a read-only bundle-slot agent", async () => {
    const slotFile = writeSlotAgent(root, "pack-a", "readonly-agent");
    const originalContent = readFileSync(slotFile, "utf-8");
    const dirA = join(root, ".pi", "bundles", "pack-a", ".pi", "agents");
    (globalThis as any).__piWebSessionBundleContext = () => ({
      agentDirs: [dirA],
      skillDirs: [],
      extensionPaths: [],
      trusted: true,
    });

    const { pi, lifecycle, commands } = makePi();
    subagentsExtension(pi);

    const notify = vi.fn();
    const select = vi.fn()
      // Main /agents menu -> open Agent types list
      .mockImplementationOnce(async (_title: string, items: string[]) =>
        items.find((item) => item.startsWith("Agent types (")),
      )
      // Back at main menu -> exit
      .mockResolvedValueOnce(undefined);
    const custom = vi.fn()
      .mockResolvedValueOnce("readonly-agent")
      .mockResolvedValueOnce(undefined);
    const editor = vi.fn();
    const confirm = vi.fn();
    const ctx = makeCtx(root, "sess-wizard", { notify, select, custom, editor, confirm });

    await lifecycle.get("session_start")({}, ctx);
    await commands.get("agents").handler("", ctx);

    expect(editor).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("read-only bundle slot"),
      "warning",
    );
    expect(existsSync(slotFile)).toBe(true);
    expect(readFileSync(slotFile, "utf-8")).toBe(originalContent);
  });
});
