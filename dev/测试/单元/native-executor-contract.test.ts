import { createRequire } from "node:module";
import { Context } from "@deepseek-ai/cordis";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import ToolsService from "@deepseek-ai/dsh-tools";
import { describe, expect, it, vi } from "vitest";

import { resolveConfig } from "../../../src/config.js";
import { apply as registerPersistentBash } from "../../../src/tools/persistent.js";
import { registerOneShotTools } from "../../../src/tools/register.js";
import { importHostModule, mountSessionProjections } from "../fixtures/installed-dsh.js";

async function setup(withRoot = true) {
  const ctx = new Context();
  await mountSessionProjections(ctx);
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  const spawn = vi.fn(() => { throw new Error("restricted Git Bash must start zero processes"); });
  const services: Record<string, unknown> = {
    sandboxPolicy: { resolve: () => ({ mode: "workspace-write", workspaceRoot: "C:\\fixture" }) },
    subprocess: { spawn },
  };
  // Use the real installed registry, schema validation and dispatch pipeline;
  // inject only the policy/process boundary so this is portable without WSL.
  registerOneShotTools({
    tools: ctx.tools,
    get: (name: string) => services[name],
  } as unknown as Context, resolveConfig());
  if (withRoot) {
    await ctx.plugin(await importHostModule("@deepseek-ai/dsh-tool-registry-native"));
  }
  return { ctx, spawn };
}

function input(args: Record<string, unknown>, name = "git_bash") {
  return {
    calls: [{ type: "tool-call" as const, id: "native-contract" as any, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  };
}

describe("installed native root tool registry compatibility", () => {
  it("routes registered tools through batch dispatch and retains zero-process denial", async () => {
    const { ctx, spawn } = await setup();
    try {
      expect(ctx.tools.get("git_bash")).toBeDefined();
      const assembly = await ctx.systemPrompt.assemble({});
      expect(assembly.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["wsl_bash", "git_bash"]));
      const batch = await ctx.tools.execute(input({ command: "printf denied", description: "denied native execution" }));
      expect(batch.results).toHaveLength(1);
      expect(batch.results[0]).toMatchObject({
        callId: "native-contract",
        result: { isError: false, value: { sandbox: { mode: "workspace-write", denied: true } } },
      });
      expect(spawn).not.toHaveBeenCalled();
    } finally { await ctx.fiber.dispose(); }
  });

  it("refuses all three local shells on a non-local execution host before policy or spawn", async () => {
    const { ctx, spawn } = await setup();
    try {
      const installAnchor = createRequire(import.meta.url).resolve("@deepseek-ai/dsh/package.json");
      ctx.provide("profileContext", { installAnchor });
      ctx.provide("terminals", { spawn });
      ctx.provide("workingDirectory", { ensure: vi.fn() });
      ctx.provide("execHosts", { list: () => [{ handle: "remote", displayName: "Fixture" }] });
      await registerPersistentBash(ctx);
      await ctx.plugin(await importHostModule("@deepseek-ai/dsh-tool-exec-host"), { style: "parameter" });
      const preExecute = vi.fn((_exec, next) => next());
      ctx.on("tools/pre-execute", preExecute);
      for (const name of ["bash", "wsl_bash", "git_bash"]) {
        const batch = await ctx.tools.execute(input({
          host: "remote", command: "printf refused", ...(name === "bash" ? {} : { description: "remote" }),
        }, name));
        expect(batch.results[0]?.result).toMatchObject({
          isError: true, error: { info: { name: "HostUnsupportedError", code: "HOST_UNSUPPORTED" } },
        });
      }
      expect(preExecute).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally { await ctx.fiber.dispose(); }
  });

  it("rejects malformed model arguments before reaching the process boundary", async () => {
    const { ctx, spawn } = await setup();
    try {
      const batch = await ctx.tools.execute(input({ command: "printf denied" }));
      expect(batch.results[0]?.result.isError).toBe(true);
      expect(spawn).not.toHaveBeenCalled();
    } finally { await ctx.fiber.dispose(); }
  });

  it("fails closed when the host has no selected root registry", async () => {
    const { ctx, spawn } = await setup(false);
    try {
      await expect(ctx.tools.execute(input({ command: "printf denied", description: "missing root registry" })))
        .rejects.toMatchObject({ name: "ToolRegistryUnavailableError" });
      expect(spawn).not.toHaveBeenCalled();
    } finally { await ctx.fiber.dispose(); }
  });
});
