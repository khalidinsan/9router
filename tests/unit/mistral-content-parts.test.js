import { describe, it, expect } from "vitest";
import { flattenDeltaContentParts, flattenMessageContentParts } from "../../open-sse/providers/mistralStream.js";

// Upstream shape when reasoning is on (captured from api.mistral.ai): thinking
// and visible text arrive as content parts on `delta.content`, which the OpenAI
// schema does not allow and which broke strict clients and every translation.
const partsChunk = () => ({
  id: "chunk_1",
  object: "chat.completion.chunk",
  choices: [
    {
      index: 0,
      delta: {
        index: 0,
        content: [
          { type: "thinking", thinking: [{ type: "text", text: "We need" }], closed: true },
          { type: "text", text: "4" },
        ],
      },
      finish_reason: "stop",
      response_error: { content_validation: ["valid_think_chunk"] },
    },
  ],
});

describe("Mistral content parts", () => {
  it("flattens a thinking chunk into content:string + reasoning_content:string", () => {
    const chunk = partsChunk();
    expect(flattenDeltaContentParts(chunk)).toBe(true);

    const choice = chunk.choices[0];
    expect(choice.delta.content).toBe("4");
    expect(choice.delta.reasoning_content).toBe("We need");
    expect(choice.response_error).toBeUndefined();
  });

  it("keeps thinking-only chunks without inventing content", () => {
    const chunk = { choices: [{ delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "hmm" }] }] } }] };
    flattenDeltaContentParts(chunk);
    expect(chunk.choices[0].delta.content).toBe("");
    expect(chunk.choices[0].delta.reasoning_content).toBe("hmm");
  });

  it("appends to reasoning already supplied by the upstream", () => {
    const chunk = { choices: [{ delta: { reasoning_content: "A", content: [{ type: "thinking", thinking: "B" }] } }] };
    flattenDeltaContentParts(chunk);
    expect(chunk.choices[0].delta.reasoning_content).toBe("AB");
  });

  it("leaves ordinary string deltas untouched", () => {
    const chunk = { choices: [{ delta: { content: "plain" } }] };
    expect(flattenDeltaContentParts(chunk)).toBe(false);
    expect(chunk.choices[0].delta.content).toBe("plain");
  });

  it("handles tool-call chunks that carry no content", () => {
    const chunk = { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1" }] } }] };
    expect(flattenDeltaContentParts(chunk)).toBe(false);
  });

  it("flattens a non-streaming message the same way", () => {
    const body = {
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: [{ type: "text", text: "We need" }], closed: true },
              { type: "text", text: "4" },
            ],
          },
          finish_reason: "stop",
        },
      ],
    };
    expect(flattenMessageContentParts(body)).toBe(true);
    expect(body.choices[0].message.content).toBe("4");
    expect(body.choices[0].message.reasoning_content).toBe("We need");
  });

  it("accepts content strings and nested text arrays from other vendors", () => {
    const chunk = {
      choices: [
        {
          delta: {
            content: [
              "pre ",
              { type: "text", text: [{ type: "text", text: "mid" }] },
              { type: "text", text: " post" },
            ],
          },
        },
      ],
    };
    flattenDeltaContentParts(chunk);
    expect(chunk.choices[0].delta.content).toBe("pre mid post");
  });
});
