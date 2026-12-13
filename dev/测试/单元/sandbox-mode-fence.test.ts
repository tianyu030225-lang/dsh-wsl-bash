import { resolve } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import WorkingDirectoryService from "@deepseek-ai/dsh-working-directory";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import { describe, expect, it, vi } from "vitest";

import { resolveConfig } from "../../../src/config.js";
import { WslTerminalBackend } from "../../../src/wsl/backend.js";
import { importHostModule, mountSessionProjections } from "../fixtures/installed-dsh.js";

// The official policy service validates paths in the current execution world:
// Windows Node receives a Windows absolute path, while WSL/Linux receives the
// same checkout's /mnt/c absolute path. This test does not need the directory
// to exist because it only exercises the mode-fence state transition.
const SANDBOX_WORKSPACE = process.cwd();

function fenceFailure(reason: RegExp) {
  // Cordis 4.2 reports the dispatch failures together. A generic listener
  // failure would not demonstrate that our pre-commit guard vetoed the event.
  return expect.objectContaining({
    errors: expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(reason) })]),
  });
}

describe("official session/projection sandbox fence", () => {
  it("rejects changing permissions or the workspace mount before commit while a restricted owner is active", async () => {
    const root = new Context();
    let detachSession: (() => void) | undefined;
    let data: Awaited<ReturnType<Context["sessionData"]["create"]>> | undefined;
    try {
      await root.plugin((await importHostModule("@deepseek-ai/dsh-session-store")).SessionStore);
      await mountSessionProjections(root);
      await root.plugin(SystemPrompt);
      // Exercise the host's live directory projection without touching the filesystem.
      root.provide("fs", {});
      await root.plugin(WorkingDirectoryService, { defaultDirectory: SANDBOX_WORKSPACE });
      await root.plugin((await importHostModule("@deepseek-ai/dsh-sandbox-policy")).SandboxPolicyService, {
        mode: "workspace-write",
        workspaceRoot: SANDBOX_WORKSPACE,
      });

      const { SessionId } = await importHostModule("@deepseek-ai/dsh-session");
      data = await root.sessionData.create(SessionId("sandbox-fence-test"), { cwd: SANDBOX_WORKSPACE });
      const session = root.sessions.prepare(data, { mode: "create" });
      detachSession = root.sessions.enter(session);
      root.sessions.announce(session);
      const beforeSeq = session.seq;
      const active = { id: session.id, session, ctx: root };
      const terminals = {
        hasOwnerActivity: vi.fn(() => true),
      };
      const backendContext = {
        terminals,
        sandboxPolicy: root.sandboxPolicy,
        subprocess: {
          spawn: vi.fn(() => {
            throw new Error("preflight-stop");
          }),
        },
      } as any;
      const backend = new WslTerminalBackend(backendContext, resolveConfig());

      await expect(
        backend.spawn({
          type: "wsl",
          sessionId: "sandbox-fence-terminal" as any,
          owner: active as any,
          cwd: SANDBOX_WORKSPACE,
          name: "sandbox-fence",
        }),
      ).rejects.toThrow(/preflight-stop|WSL|sandbox/i);
      expect(terminals.hasOwnerActivity).not.toHaveBeenCalled();

      expect(() => session.append("sandbox/mode", { mode: "read-only" })).toThrow(
        fenceFailure(/cannot change sandbox mode/i),
      );
      expect(session.seq).toBe(beforeSeq);
      expect(root.sandboxPolicy.resolve({ session }).mode).toBe(
        "workspace-write",
      );
      expect(root.sandboxPolicy.overrideOf(session)).toBeUndefined();

      const newRoot = resolve(SANDBOX_WORKSPACE, "another-workspace");
      expect(() => session.append("workspace-root/change", { cwd: newRoot })).toThrow(
        fenceFailure(/cannot change the workspace root/i),
      );
      expect(session.seq).toBe(beforeSeq);

      expect(root.sandboxPolicy.resolve({ session }).workspaceRoot).toBe(SANDBOX_WORKSPACE);

      terminals.hasOwnerActivity.mockReturnValue(false);
      expect(() => session.append("workspace-root/change", { cwd: newRoot })).not.toThrow();
      expect(() => session.append("sandbox/mode", { mode: "read-only" })).not.toThrow();
      expect(root.sandboxPolicy.resolve({ session }).mode).toBe(
        "read-only",
      );
      expect(root.sandboxPolicy.overrideOf(session)).toBe("read-only");
      expect(root.sandboxPolicy.resolve({ session }).workspaceRoot).toBe(newRoot);
    } finally {
      try {
        detachSession?.();
        await data?.close();
      } finally {
        await root.fiber.dispose();
      }
    }
  });
});
