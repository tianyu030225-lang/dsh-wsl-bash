/**
 * The small adapter around DSH's escalation seam.
 *
 * Keeping this adapter in the tool layer is intentional: the executable
 * runners do not decide whether a user has approved an elevation.  They only
 * receive the resulting mode.  This makes it possible to test argv and
 * fail-closed behaviour without constructing a Cordis context.
 */

import { approveEscalation as dshApproveEscalation, SandboxEscalationError } from "@deepseek-ai/dsh-sandbox";
import type { EscalationApproval, SandboxEscalationErrorCode } from "@deepseek-ai/dsh-sandbox";

export const SANDBOX_MODES = [
  "read-only",
  "workspace-write",
  "danger-full-access",
] as const;

export type SandboxMode = (typeof SANDBOX_MODES)[number];

export interface ApprovalRequest {
  requestedMode: SandboxMode;
  justification: string;
  effectiveMode: SandboxMode;
  subject: string;
}

/** The exact approval ingredients used by the official tools. */
export interface ApprovalContext {
  /** Kept structurally loose so host mocks can be used in tests. */
  approver: unknown;
  agent: unknown;
  callId: string;
  toolName: string;
  signal: AbortSignal;
}

export type ApproveEscalation = (
  request: ApprovalRequest,
  context: ApprovalContext,
) => Promise<SandboxMode>;

/**
 * Delegate the approval decision to DSH. The plugin checks strict widening
 * first because DSH 0.3 treats equal or narrower requests as no-ops.
 */
export const approveEscalation: ApproveEscalation = async (request, context) =>
  (await dshApproveEscalation(
    request,
    context as unknown as EscalationApproval<unknown, string>,
  )) as SandboxMode;

/** Preserve only the official structured escalation error in a denial result. */
export function escalationCode(error: unknown): SandboxEscalationErrorCode | undefined {
  return error instanceof SandboxEscalationError ? error.code : undefined;
}

export function isSandboxMode(value: unknown): value is SandboxMode {
  return typeof value === "string" &&
    (SANDBOX_MODES as readonly string[]).includes(value);
}

export function validateSandboxRequest(
  mode: unknown,
  justification: unknown,
): asserts mode is SandboxMode {
  if (!isSandboxMode(mode)) {
    throw new Error(`invalid sandbox_permissions: ${JSON.stringify(mode)}`);
  }
  if (typeof justification !== "string" || justification.trim().length === 0) {
    throw new Error("sandbox_permissions requires a non-empty justification");
  }
}

/**
 * A local guard used before the official helper.  The helper remains the
 * authority; this guard only prevents a malformed request from reaching it.
 */
export function isStrictWidening(
  effectiveMode: SandboxMode,
  requestedMode: SandboxMode,
): boolean {
  const rank: Record<SandboxMode, number> = {
    "read-only": 0,
    "workspace-write": 1,
    "danger-full-access": 2,
  };
  return rank[requestedMode] > rank[effectiveMode];
}

export async function approveOneShotEscalation(
  request: ApprovalRequest,
  context: ApprovalContext,
  approver: ApproveEscalation = approveEscalation,
): Promise<SandboxMode> {
  validateSandboxRequest(request.requestedMode, request.justification);
  if (!isStrictWidening(request.effectiveMode, request.requestedMode)) {
    throw new SandboxEscalationError(
      `sandbox_permissions must strictly widen ${request.effectiveMode}; got ${request.requestedMode}`,
      "SANDBOX_ESCALATION_INVALID_ARGUMENT",
    );
  }
  if (context.signal.aborted) {
    throw new Error("tool call aborted before sandbox escalation");
  }
  return approver(request, context);
}
