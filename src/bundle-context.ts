import { isAbsolute } from "node:path";

/**
 * Read-only view of a parent session's active bundle-slot resources, supplied
 * by an embedding host (pi-web) via `globalThis.__piWebSessionBundleContext`.
 *
 * All path arrays are already ordered for direct consumption:
 * - `agentDirs`: ascending slot order (later wins; project root still overrides all).
 * - `skillDirs`: descending slot order (first wins; placed after project root).
 * - `extensionPaths`: resolved extension entry files in ascending slot order.
 *
 * When running standalone (CLI) or when the host reports `trusted: false`,
 * `readSessionBundleContext()` returns `undefined` so behavior is unchanged.
 */
export interface SessionBundleContext {
  readonly agentDirs: readonly string[];
  readonly skillDirs: readonly string[];
  readonly extensionPaths: readonly string[];
}

interface RawBundleContextSnapshot {
  agentDirs?: unknown;
  skillDirs?: unknown;
  extensionPaths?: unknown;
  trusted?: unknown;
}

type BundleContextHook = (sessionId: string) => RawBundleContextSnapshot | undefined;

function sanitizeAbsolutePaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || !isAbsolute(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Query the host's per-session bundle context hook defensively.
 * Never throws: a missing, throwing, untrusted, or malformed hook degrades to
 * `undefined` so CLI and standalone runs are unaffected.
 */
export function readSessionBundleContext(
  sessionId: string | undefined | null,
): SessionBundleContext | undefined {
  if (!sessionId) return undefined;
  const hook = (
    globalThis as {
      __piWebSessionBundleContext?: BundleContextHook;
    }
  ).__piWebSessionBundleContext;
  if (typeof hook !== "function") return undefined;

  let raw: RawBundleContextSnapshot | undefined;
  try {
    raw = hook(sessionId);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  if (raw.trusted === false) return undefined;

  const agentDirs = sanitizeAbsolutePaths(raw.agentDirs);
  const skillDirs = sanitizeAbsolutePaths(raw.skillDirs);
  const extensionPaths = sanitizeAbsolutePaths(raw.extensionPaths);
  if (agentDirs.length === 0 && skillDirs.length === 0 && extensionPaths.length === 0) {
    return undefined;
  }
  return { agentDirs, skillDirs, extensionPaths };
}
