/**
 * Mistral streams reasoning as OpenAI *content parts* on `delta.content` when the
 * caller asks for reasoning (`reasoning_effort`, thinking models):
 *
 *   {"choices":[{"delta":{"content":[
 *      {"type":"thinking","thinking":[{"type":"text","text":"We"}],"closed":true},
 *      {"type":"text","text":"4"}]}}]}
 *
 * The OpenAI Chat Completions schema defines `delta.content` as `string | null`
 * (content parts belong to the *input* message, not to deltas), so strict SDKs
 * reject the chunk outright — `Expected string | null at choices[0].delta.content`
 * — and every format translation that reads `delta.content` as a string (Claude,
 * Responses) turns it into `"[object Object]"`.
 *
 * Flattening here, before any client-format conversion, keeps all three wire
 * formats correct: thinking text goes to `reasoning_content` (the DeepSeek
 * convention the rest of the gateway already uses), visible text stays in
 * `content` as a string.
 */

function textOf(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    let out = "";
    for (const part of value) out += textOf(part);
    return out;
  }
  if (value && typeof value === "object" && typeof value.text !== "undefined") {
    return textOf(value.text);
  }
  return "";
}

/**
 * Mutates the chunk in place. Returns true when anything changed, so a
 * passthrough caller knows to re-serialize it.
 *
 * @param {object} chunk parsed OpenAI-shaped completion chunk
 */
export function flattenDeltaContentParts(chunk) {
  if (!chunk || !Array.isArray(chunk.choices)) return false;
  let changed = false;

  for (const choice of chunk.choices) {
    if (!choice || typeof choice !== "object") continue;

    // Vendor validation report riding on the choice — not part of the schema.
    if ("response_error" in choice) {
      delete choice.response_error;
      changed = true;
    }

    const delta = choice.delta;
    if (!delta || !Array.isArray(delta.content)) continue;

    let text = "";
    let thinking = "";
    for (const part of delta.content) {
      if (typeof part === "string") {
        text += part;
        continue;
      }
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking") {
        thinking += textOf(part.thinking ?? part.text);
      } else {
        text += textOf(part.text ?? part);
      }
    }

    if (thinking) {
      delta.reasoning_content =
        (typeof delta.reasoning_content === "string" ? delta.reasoning_content : "") + thinking;
    }
    delta.content = text;
    changed = true;
  }

  return changed;
}

/**
 * Same flattening for a non-streaming completion body (`choices[].message`).
 * Mistral answers `stream:false` with the identical content-parts array.
 *
 * @param {object} body parsed OpenAI-shaped completion
 */
export function flattenMessageContentParts(body) {
  if (!body || !Array.isArray(body.choices)) return false;
  let changed = false;

  for (const choice of body.choices) {
    if (!choice || typeof choice !== "object") continue;
    if ("response_error" in choice) {
      delete choice.response_error;
      changed = true;
    }

    const message = choice.message;
    if (!message || !Array.isArray(message.content)) continue;

    let text = "";
    let thinking = "";
    for (const part of message.content) {
      if (typeof part === "string") {
        text += part;
        continue;
      }
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking") {
        thinking += textOf(part.thinking ?? part.text);
      } else {
        text += textOf(part.text ?? part);
      }
    }

    if (thinking) {
      message.reasoning_content =
        (typeof message.reasoning_content === "string" ? message.reasoning_content : "") + thinking;
    }
    message.content = text;
    changed = true;
  }

  return changed;
}
