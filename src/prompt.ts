import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { LanguageModelV3Prompt, LanguageModelV3ToolResultOutput, LanguageModelV3ToolResultPart } from "@ai-sdk/provider";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/**
 * The tool results OpenCode sends after the last assistant message: the answers to the calls the
 * previous step emitted, which resolve the held bridge calls (issue #7, S3). Empty when the prompt
 * ends with anything but tool messages, such as a new user message.
 */
export function trailingToolResults(prompt: LanguageModelV3Prompt): LanguageModelV3ToolResultPart[] {
  let start = prompt.length;
  while (start > 0 && prompt[start - 1]!.role === "tool") start--;
  const results: LanguageModelV3ToolResultPart[] = [];
  for (const message of prompt.slice(start)) {
    if (message.role !== "tool") continue;
    for (const part of message.content) if (part.type === "tool-result") results.push(part);
  }
  return results;
}

/** Maps an OpenCode tool output to the MCP result that answers the held `tools/call`. */
export function toCallToolResult(output: LanguageModelV3ToolResultOutput): CallToolResult {
  const text = (value: string) => ({ type: "text" as const, text: value });
  switch (output.type) {
    case "text":
      return { content: [text(output.value)] };
    case "json":
      return { content: [text(JSON.stringify(output.value))] };
    case "error-text":
      return { content: [text(output.value)], isError: true };
    case "error-json":
      return { content: [text(JSON.stringify(output.value))], isError: true };
    case "execution-denied":
      return {
        content: [text(output.reason === undefined ? "Tool execution denied" : `Tool execution denied: ${output.reason}`)],
        isError: true,
      };
    case "content":
      return {
        content: output.value.map((part) => {
          if (part.type === "text") return text(part.text);
          if (part.type === "file-data" && part.mediaType.startsWith("image/")) {
            return { type: "image" as const, data: part.data, mimeType: part.mediaType };
          }
          return text(`[${part.type} output omitted]`);
        }),
      };
  }
}

/**
 * Builds the ACP prompt for one turn: the text parts of the last user message,
 * in order. Grok keeps its own conversation per ACP session, so earlier turns,
 * system messages and tool parts are not resent here; system rules travel
 * through `_meta.rules` and tools are the bridge's job (issue #7).
 */
export function toAcpPrompt(prompt: LanguageModelV3Prompt): ContentBlock[] {
  const last = prompt.findLast((message) => message.role === "user");
  const blocks: ContentBlock[] = [];
  if (last?.role === "user") {
    for (const part of last.content) {
      if (part.type === "text") blocks.push({ type: "text", text: part.text });
    }
  }
  if (blocks.length === 0) throw new Error("No user text in prompt");
  return blocks;
}