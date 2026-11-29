import type { Context } from "@deepseek-ai/cordis";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const hostRequire = createRequire(createRequire(import.meta.url).resolve("@deepseek-ai/dsh/package.json"));

/** Load transitive public services from the real CLI's dependency graph. */
export function importHostModule(name: string) {
  return import(pathToFileURL(hostRequire.resolve(name)).href);
}

export async function mountSessionProjections(ctx: Context) {
  const { SessionProjectionRegistry } = await importHostModule("@deepseek-ai/dsh-session-projection");
  return ctx.plugin(SessionProjectionRegistry);
}
