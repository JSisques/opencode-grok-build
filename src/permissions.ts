import type { PermissionOptionKind, RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";

/** The tool name prefixes Grok Build gives the bridge's tools (ADR 0001, spike steps 3 and 4). */
const BRIDGE_PREFIXES = ["mcp__opencode__", "opencode__"];
const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

/** Tells whether the tool bridge lists an OpenCode tool (unprefixed name) for the current step. */
export type ListedTool = (name: string) => boolean;

/**
 * Answers a Grok Build `session/request_permission` (ADR 0001, D3; issue #8). OpenCode is the single approval
 * point: a call to a tool the bridge lists for the current step is allowed once, because OpenCode runs its own
 * permission check when it runs the tool. Everything else, including any request when the process has no bridge
 * (`listed` undefined), is denied with `reject_once`, or cancelled when no reject option is offered. A request
 * whose options cannot be read is cancelled; nothing is ever allowed always.
 */
export function answerPermission(request: RequestPermissionRequest, listed: ListedTool | undefined): RequestPermissionResponse {
  try {
    const options: unknown = request.options;
    if (!Array.isArray(options)) return CANCELLED;
    const allowed = listed !== undefined && isListedBridgeCall(request.toolCall, listed);
    if (allowed) return select(options, "allow_once") ?? select(options, "reject_once") ?? CANCELLED;
    return select(options, "reject_once") ?? CANCELLED;
  } catch {
    return CANCELLED;
  }
}

/**
 * A `use_tool` call for a listed bridge tool, as Grok Build describes it: `rawInput` =
 * `{ variant: "UseTool", tool_name }`. Only own properties count, so nothing is read from a prototype.
 */
function isListedBridgeCall(toolCall: unknown, listed: ListedTool): boolean {
  if (!isRecord(toolCall)) return false;
  const rawInput = own(toolCall, "rawInput");
  if (!isRecord(rawInput) || own(rawInput, "variant") !== "UseTool") return false;
  const name = own(rawInput, "tool_name");
  if (typeof name !== "string") return false;
  const prefix = BRIDGE_PREFIXES.find((candidate) => name.startsWith(candidate));
  if (prefix === undefined || name.length === prefix.length) return false;
  return listed(name.slice(prefix.length)) === true;
}

function select(options: readonly unknown[], kind: PermissionOptionKind): RequestPermissionResponse | undefined {
  for (const option of options) {
    if (!isRecord(option) || own(option, "kind") !== kind) continue;
    const optionId = own(option, "optionId");
    if (typeof optionId === "string") return { outcome: { outcome: "selected", optionId } };
  }
  return undefined;
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
