// Synthetic session for the loopback TUI test; no user data or model calls.
import { SessionManager } from "@earendil-works/pi-coding-agent";

const [cwd, sessions] = process.argv.slice(2);
const sm = SessionManager.create(cwd, sessions);
for (let i = 0; i < 32; i++) {
  const timestamp = Date.now();
  const id = `call_read_${i}`;
  sm.appendMessage({ role: "user", content: `Synthetic user turn ${i}`, timestamp });
  sm.appendMessage({
    role: "assistant",
    content: [
      { type: "text", text: `Synthetic assistant turn ${i}` },
      { type: "toolCall", id, name: "read", arguments: { path: `fixture-${i}.txt` } },
    ],
    api: "openai-completions", provider: "smoke", model: "handoff-smoke", stopReason: "toolUse", timestamp,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  sm.appendMessage({
    role: "toolResult", toolName: "read", toolCallId: id, isError: false, timestamp,
    content: [{ type: "text", text: `${"a".repeat(2000)}PROJECTION_PRIVATE_MIDDLE_${i};${"z".repeat(2000)}` }],
  });
}
console.log(sm.getSessionFile());
