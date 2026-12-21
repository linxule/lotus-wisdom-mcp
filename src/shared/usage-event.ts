// The Analytics Engine data point for a request to the hosted endpoint. Kept
// here, apart from the Worker, so the positions can be unit-tested: SQL reads
// them by number (worker/ANALYTICS.md), and rows already written cannot be
// re-ordered.
import { isRecord, parseClient, requestIdentity } from "./parse-client.js";
import { LOTUS_TOOL_NAME, SUMMARY_TOOL_NAME } from "./tool-defs.js";
import { getWisdomDomain } from "./wisdom.js";

export type UsageEvent = {
  indexes: [client: string];
  blobs: [
    event: "session" | "step" | "summary",
    tag: string,
    domain: string,
    userAgent: string,
    protocolVersion: string,
    clientInfo: string,
  ];
  doubles?: [stepNumber: number, totalSteps: number, nextNeeded: 0 | 1];
};

const USER_AGENT_LIMIT = 200;
const TAG_LIMIT = 32;

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

// A GET to the MCP endpoint: a client asking for an event stream. It gets a
// 405, and is still counted.
export function sessionEvent(
  userAgent: string,
  headerVersion: string | null,
): UsageEvent {
  const { protocolVersion } = requestIdentity(undefined, headerVersion);
  return {
    indexes: [parseClient(userAgent)],
    blobs: [
      "session",
      "",
      "",
      userAgent.substring(0, USER_AGENT_LIMIT),
      protocolVersion,
      "",
    ],
  };
}

// A POSTed JSON-RPC message, when it calls one of the two tools; null for
// everything else. Built from the request as sent, before the server validates
// it, so a malformed argument is recorded as if it were missing.
export function toolCallEvent(
  body: unknown,
  userAgent: string,
  headerVersion: string | null,
): UsageEvent | null {
  if (!isRecord(body) || body.method !== "tools/call") return null;
  const params = body.params;
  if (!isRecord(params)) return null;
  const isStep = params.name === LOTUS_TOOL_NAME;
  if (!isStep && params.name !== SUMMARY_TOOL_NAME) return null;

  const indexes: UsageEvent["indexes"] = [parseClient(userAgent)];
  const ua = userAgent.substring(0, USER_AGENT_LIMIT);
  const { protocolVersion, clientInfo } = requestIdentity(params, headerVersion);
  if (!isStep) {
    return {
      indexes,
      blobs: ["summary", "", "", ua, protocolVersion, clientInfo],
    };
  }

  const args = isRecord(params.arguments) ? params.arguments : {};
  const tag =
    typeof args.tag === "string" ? args.tag.substring(0, TAG_LIMIT) : "";
  return {
    indexes,
    blobs: [
      "step",
      tag,
      tag ? getWisdomDomain(tag) : "",
      ua,
      protocolVersion,
      clientInfo,
    ],
    doubles: [
      count(args.stepNumber),
      count(args.totalSteps),
      args.nextStepNeeded === false ? 0 : 1,
    ],
  };
}
