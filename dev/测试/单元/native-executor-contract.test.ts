import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Context } from "@deepseek-ai/cordis";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import ToolsService, { defineTool } from "@deepseek-ai/dsh-tools";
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

async function mountPersistent(ctx: Context, spawn: ReturnType<typeof vi.fn>) {
  const installAnchor = createRequire(import.meta.url).resolve("@deepseek-ai/dsh/package.json");
  ctx.provide("profileContext", { installAnchor });
  ctx.provide("terminals", { spawn });
  ctx.provide("workingDirectory", { ensure: vi.fn() });
  await registerPersistentBash(ctx);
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
      await mountPersistent(ctx, spawn);
      ctx.provide("execHosts", { list: () => [{ handle: "remote", displayName: "Fixture" }] });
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

  it("keeps descriptions in model schemas but accepts omission during execution and replay", async () => {
    const { ctx, spawn } = await setup();
    try {
      const { tools } = await ctx.systemPrompt.assemble({});
      const args = { command: "printf denied", workdir: "C:\\fixture" };
      for (const name of ["git_bash", "wsl_bash"]) {
        expect(tools.find((entry) => entry.name === name)?.parameters.required)
          .toEqual(["command", "description"]);
        const tool = ctx.tools.get(name)!;
        const card = tool.presentCall!(args);
        expect(card).toStrictEqual({ card: "terminal", title: args.command, cwd: args.workdir });
        expect(tool.presentCall!({ ...args, description: "Print text" }))
          .toStrictEqual({ ...card, description: "Print text" });
        expect(tool.presentCall!({ ...args, description: null })).toBeUndefined();
      }
      const batch = await ctx.tools.execute(input(args));
      expect(batch.results[0]?.result).toMatchObject({
        isError: false, value: { sandbox: { mode: "workspace-write", denied: true } },
      });
      expect(spawn).not.toHaveBeenCalled();
    } finally { await ctx.fiber.dispose(); }
  });

  it.each(["git_bash", "wsl_bash"])("refuses malformed %s calls before starting a process", async (name) => {
    const { ctx, spawn } = await setup();
    try {
      for (const args of [
        {}, { command: " " }, { command: "printf ok", description: null },
        { command: "printf ok", description: 0 }, { command: "printf ok", description: "  " },
        { command: "printf ok", description: "bad\0label" },
      ]) {
        const batch = await ctx.tools.execute(input(args, name));
        expect(batch.results[0]?.result.isError).toBe(true);
      }
      expect(spawn).not.toHaveBeenCalled();
    } finally { await ctx.fiber.dispose(); }
  });

  it("honors the installed Chat allowlist for both tool declarations and dispatch", async () => {
    const { ctx, spawn } = await setup(false);
    try {
      const host = createRequire(createRequire(import.meta.url).resolve("@deepseek-ai/dsh/package.json"));
      const { parseEntryYaml } = await importHostModule("@deepseek-ai/cordis-plugin-include");
      const patch = parseEntryYaml(readFileSync(host.resolve("@deepseek-ai/dsh-web-app/presets/chat.patch.yml"), "utf8"));
      const chat = patch.flatMap((row: any) => row.insert ?? []).find((row: any) => row.config?.id === "chat");
      const registry = chat.config.plugins.find((row: any) => row.name === "@deepseek-ai/dsh-tool-registry-native");
      expect(registry.config.allow).toEqual(["web_search", "web_fetch"]);
      await ctx.plugin(await importHostModule(registry.name), registry.config);
      await mountPersistent(ctx, spawn);
      ctx.tools.register(defineTool({
        name: "web_search", description: "Local test control", parameters: {},
        output: { schema: { type: "string" }, render: () => [] },
        execute: async () => "ok",
      }));
      const assembly = await ctx.systemPrompt.assemble({});
      expect(assembly.tools.map((tool) => tool.name)).toEqual(["web_search"]);
      const preExecute = vi.fn((_exec, next) => next());
      ctx.on("tools/pre-execute", preExecute);
      for (const name of ["bash", "git_bash", "wsl_bash"]) {
        expect(ctx.tools.get(name)).toBeUndefined();
        const batch = await ctx.tools.execute(input({ command: "printf refused" }, name));
        expect(batch.results[0]?.result).toMatchObject({
          isError: true, error: { info: { code: "UNKNOWN_TOOL" } },
        });
      }
      expect(preExecute).not.toHaveBeenCalled();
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
