// Synthetic session for the loopback TUI test; no user data or model calls.
import { SessionManager } from "@earendil-works/pi-coding-agent";

const [cwd, sessions, api = "openai-completions"] = process.argv.slice(2);
const responses = api === "openai-responses";
const sm = SessionManager.create(cwd, sessions);
for (let i = 0; i < 32; i++) {
  const timestamp = Date.now();
  const id = `call_read_${i}${responses ? `|fc_read_${i}` : ""}`;
  sm.appendMessage({ role: "user", content: `Synthetic user turn ${i}`, timestamp });
  sm.appendMessage({
    role: "assistant",
    content: [
      ...(responses && i === 0 ? [{
        type: "thinking", thinking: "", thinkingSignature: JSON.stringify({
          type: "reasoning", id: "rs_read_0", summary: [], encrypted_content: "synthetic-replay-only",
        }),
      }] : []),
      { type: "text", text: `Synthetic assistant turn ${i}` },
      { type: "toolCall", id, name: "read", arguments: { path: `fixture-${i}.txt` } },
    ],
    api, provider: "smoke", model: "handoff-smoke", stopReason: "toolUse", timestamp,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  // Make eligible old output dominate enough for capped savings to pass the
  // cache gate, while leaving a recent result with a marker to check fidelity.
  const padding = i < 24 ? 2000 : 400;
  sm.appendMessage({
    role: "toolResult", toolName: "read", toolCallId: id, isError: false, timestamp,
    content: [{ type: "text", text: `${"a".repeat(padding)}PROJECTION_PRIVATE_MIDDLE_${i};${"z".repeat(padding)}` }],
  });
}
console.log(sm.getSessionFile());
