import type { SandboxMode } from "./approval.js";
import { validateTimeout } from "./process.js";

export interface OneShotArgs {
  command: string;
  description?: string | undefined;
  workdir?: string | undefined;
  timeoutMs?: number | undefined;
  sandbox_permissions?: SandboxMode | undefined;
  justification?: string | undefined;
}

export function validateOneShotArgs(args: OneShotArgs): void {
  if (typeof args.command !== "string" || args.command.trim().length === 0) {
    throw new Error("invalid command: expected a non-empty string");
  }
  if (args.command.includes("\0")) {
    throw new Error("invalid command: NUL bytes are not allowed");
  }
  if (args.description !== undefined) {
    if (typeof args.description !== "string" || args.description.trim().length === 0) {
      throw new Error("invalid description: expected a non-empty string");
    }
    if (args.description.includes("\0")) {
      throw new Error("invalid description: NUL bytes are not allowed");
    }
  }
  validateTimeout(args.timeoutMs);
  if (args.sandbox_permissions !== undefined && args.justification === undefined) {
    throw new Error("sandbox_permissions requires justification");
  }
  if (args.justification !== undefined && args.sandbox_permissions === undefined) {
    throw new Error("justification requires sandbox_permissions");
  }
}
