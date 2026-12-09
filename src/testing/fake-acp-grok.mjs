// Test-only ACP agent that stands in for `grok agent --no-leader stdio`, built with the ACP SDK.
// Every request is appended as one JSON line ({ pid, method, params }) to the file in FAKE_GROK_LOG.
// Failure switches:
// - FAKE_GROK_LOAD=fail makes `session/load` fail, as when Grok no longer has the session;
// - FAKE_GROK_INIT=fail makes `initialize` fail;
// - FAKE_GROK_NEW=fail-once makes the first `session/new` of each process fail;
// - FAKE_GROK_CONFIG=fail makes `session/set_config_option` fail;
// - FAKE_GROK_LOAD_SESSION=off stops advertising the `loadSession` capability.
// FAKE_GROK_PERMISSION=with-reject|no-reject sends `session/request_permission` during `session/new`
// (with or without a `reject_once` option) and records the client's answer as method "permission-outcome".
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";

const state = { model: "grok-4.7", effort: "high" };
let sessions = 0;
let newCalls = 0;

const PERMISSION_OPTIONS = {
  "with-reject": [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "always-allow", name: "Always allow", kind: "allow_always" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ],
  "no-reject": [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
};

function record(method, params) {
  if (process.env.FAKE_GROK_LOG) {
    appendFileSync(process.env.FAKE_GROK_LOG, `${JSON.stringify({ pid: process.pid, method, params })}\n`);
  }
}

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: state.model,
      options: [
        { value: "grok-4.7", name: "Grok 4.7" },
        { value: "grok-5", name: "Grok 5" },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning effort",
      type: "select",
      currentValue: state.effort,
      options: ["xhigh", "high", "medium", "low"].map((value) => ({ value, name: value })),
    },
  ];
}

agent({ name: "fake-grok" })
  .onRequest("initialize", ({ params }) => {
    record("initialize", params);
    if (process.env.FAKE_GROK_INIT === "fail") throw new RequestError(-32603, "initialize failed");
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: process.env.FAKE_GROK_LOAD_SESSION !== "off" },
    };
  })
  .onRequest("session/new", async ({ params, client }) => {
    record("session/new", params);
    newCalls += 1;
    if (process.env.FAKE_GROK_NEW === "fail-once" && newCalls === 1) throw new RequestError(-32603, "session/new failed");
    sessions += 1;
    const options = PERMISSION_OPTIONS[process.env.FAKE_GROK_PERMISSION ?? ""];
    if (options) {
      const response = await client.request("session/request_permission", {
        sessionId: `fake-${process.pid}-${sessions}`,
        toolCall: { toolCallId: "call-1", title: "shell" },
        options,
      });
      record("permission-outcome", response);
    }
    return { sessionId: `fake-${process.pid}-${sessions}`, configOptions: configOptions() };
  })
  .onRequest("session/load", ({ params }) => {
    record("session/load", params);
    if (process.env.FAKE_GROK_LOAD === "fail") throw new RequestError(-32603, "session not found");
    return { configOptions: configOptions() };
  })
  .onRequest("session/set_config_option", ({ params }) => {
    record("session/set_config_option", params);
    if (process.env.FAKE_GROK_CONFIG === "fail") throw new RequestError(-32603, "set_config_option failed");
    if (params.configId === "model") state.model = params.value;
    if (params.configId === "reasoning_effort") state.effort = params.value;
    return { configOptions: configOptions() };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
