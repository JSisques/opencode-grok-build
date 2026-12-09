// Test-only ACP agent that stands in for `grok agent --no-leader stdio`, built with the ACP SDK.
// Every request is appended as one JSON line ({ pid, method, params }) to the file in FAKE_GROK_LOG.
// FAKE_GROK_LOAD=fail makes `session/load` fail, as when Grok no longer has the session.
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const state = { model: "grok-4.7", effort: "high" };
let sessions = 0;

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
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } };
  })
  .onRequest("session/new", ({ params }) => {
    record("session/new", params);
    sessions += 1;
    return { sessionId: `fake-${process.pid}-${sessions}`, configOptions: configOptions() };
  })
  .onRequest("session/load", ({ params }) => {
    record("session/load", params);
    if (process.env.FAKE_GROK_LOAD === "fail") throw new Error("session not found");
    return { configOptions: configOptions() };
  })
  .onRequest("session/set_config_option", ({ params }) => {
    record("session/set_config_option", params);
    if (params.configId === "model") state.model = params.value;
    if (params.configId === "reasoning_effort") state.effort = params.value;
    return { configOptions: configOptions() };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
