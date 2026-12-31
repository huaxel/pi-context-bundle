"""Linux PTY smoke tests for the real Pi TUI. Uses only synthetic loopback traffic."""

import fcntl
import json
import os
import pathlib
import pty
import re
import select
import struct
import subprocess
import tempfile
import termios
import threading
import time
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = pathlib.Path(__file__).resolve().parents[1]
CONTROL = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[()][A-Za-z0-9])")
MODEL = "handoff-smoke"
DRAFT_MODEL = "handoff-draft"
REVIEW = "Review handoff"
CONSENT = "Send conversation history for handoff?"
# The documented maximum handoff length, exercised through the real review editor.
LONG_DRAFT = ("\n".join(f"line {i:03d} " + "x" * 30 for i in range(199)) + "\nLONG-DRAFT-END").rjust(8_000, "y")


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path not in ("/v1/chat/completions", "/v1/responses"):
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests = self.server.requests
        requests.append(request)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if self.path == "/v1/responses":
            self.responses_turn(request)
            return

        def frame(delta, reason=None):
            data = {
                "id": "chatcmpl-stub", "object": "chat.completion.chunk",
                "created": 1, "model": request["model"],
                "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
            }
            self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())

        if self.server.long_draft and history_request(request):
            frame({"role": "assistant", "content": LONG_DRAFT})
            frame({}, "stop")
            self.wfile.write(b"data: [DONE]\n\n")
            return
        if self.server.stage and len(requests) == 1:
            frame({"role": "assistant", "tool_calls": [{
                "index": 0, "id": "call_staged_fixture", "type": "function",
                "function": {"name": "propose_restart", "arguments": json.dumps({"handoff": "Staged draft."})},
            }]})
            frame({}, "tool_calls")
        elif self.server.tool_lookup and request["messages"][-1].get("role") == "user" \
                and "Approved." in str(request["messages"][-1].get("content")):
            # The real child session must recover the parent transcript through the tool.
            frame({"role": "assistant", "tool_calls": [{
                "index": 0, "id": "call_parent_lookup", "type": "function",
                "function": {"name": "parent_lookup", "arguments": json.dumps({"query": "SYNTHETIC PARENT"})},
            }]})
            frame({}, "tool_calls")
        else:
            if history_request(request):
                text = "Generated draft."
            elif any(m.get("role") == "tool" and "parent_lookup" in str(m) for m in request["messages"]):
                text = "Stub child turn complete."
            elif any(draft in str(request["messages"][-1].get("content"))
                     for draft in ("Generated draft. Approved.", "Staged draft. Approved.", "LONG-DRAFT-END")):
                text = "Stub child turn complete."
            else:
                text = "Stub parent turn complete."
            frame({"role": "assistant", "content": text})
            frame({}, "stop")
        self.wfile.write(b"data: [DONE]\n\n")

    def responses_turn(self, request):
        item = {"type": "message", "role": "assistant", "id": "msg_stub", "status": "completed",
                "content": [{"type": "output_text", "text": "Stub Responses turn complete.", "annotations": []}]}
        response = {"id": "resp_stub", "object": "response", "model": request["model"], "status": "completed",
                    "output": [item], "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}}
        for data in (
            {"type": "response.output_item.done", "output_index": 0, "item": item},
            {"type": "response.completed", "response": response},
        ):
            self.wfile.write(f"event: {data['type']}\ndata: {json.dumps(data)}\n\n".encode())


def history_request(request):
    return any("<conversation-history>" in str(message.get("content")) for message in request["messages"])


class Terminal:
    def __init__(self, fd):
        self.fd = fd
        self.output = bytearray()

    def read(self, timeout):
        if select.select([self.fd], [], [], timeout)[0]:
            try:
                self.output.extend(os.read(self.fd, 65536))
            except OSError as error:
                raise AssertionError(f"Pi PTY closed:\n{self.text()[-4000:]}") from error

    def text(self):
        return CONTROL.sub(b"", self.output).decode(errors="replace")

    def expect(self, token):
        deadline = time.monotonic() + 15
        while token not in self.text() and time.monotonic() < deadline:
            self.read(0.1)
        if token not in self.text():
            raise AssertionError(f"Missing {token!r} in Pi output:\n{self.text()[-4000:]}")

    def send(self, keys):
        # Let the previous frame finish, and let Pi distinguish a lone Escape
        # from a prefix before sending another key sequence.
        deadline = time.monotonic() + 0.2
        while time.monotonic() < deadline:
            self.read(0.025)
        self.output.clear()
        os.write(self.fd, keys)


@contextmanager
def running_pi(stage, tool_lookup=False, long_draft=False, seed_projection=False, projection=False, api="openai-completions"):
    with ThreadingHTTPServer(("127.0.0.1", 0), Stub) as server, tempfile.TemporaryDirectory() as work:
        server.stage = stage
        server.tool_lookup = tool_lookup
        server.long_draft = long_draft
        server.requests = []
        profile = pathlib.Path(work) / "profile"
        sessions = pathlib.Path(work) / "sessions"
        profile.mkdir()
        sessions.mkdir()
        config = {"providers": {provider: {
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "api": api, "apiKey": "dummy",
            "models": [{"id": model, "contextWindow": 200_000 if seed_projection else 4096, "maxTokens": 512}],
        } for provider, model in (("smoke", MODEL), ("draft", DRAFT_MODEL))}}
        (profile / "models.json").write_text(json.dumps(config), encoding="utf-8")
        env = {"PATH": os.environ["PATH"], "HOME": work, "TERM": "xterm-256color", "LANG": "C.UTF-8"}
        if projection:
            env["PI_CONTEXT_PROJECTION"] = "1"
        cmd = [
            str(ROOT / "node_modules/.bin/pi"), "--offline", "--agent-dir", str(profile),
            "--session-dir", str(sessions), "--model", f"smoke/{MODEL}",
            "-ne", "-ns", "-np", "-nc", "-na", "--no-mcp", "--no-builtin-tools", "-e", str(ROOT / "index.ts"),
        ]
        if seed_projection:
            session = subprocess.check_output(
                ["node", str(ROOT / "scripts/seed-projection-session.mjs"), work, str(sessions), api],
                env=env, text=True, timeout=10,
            ).strip()
            cmd.extend(["--session", session])
        threading.Thread(target=server.serve_forever, daemon=True).start()
        master, slave = pty.openpty()
        proc = None
        try:
            try:
                fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
                proc = subprocess.Popen(cmd, cwd=work, env=env, stdin=slave, stdout=slave, stderr=slave,
                                        start_new_session=True)
            finally:
                os.close(slave)
            terminal = Terminal(master)
            terminal.expect(MODEL)
            yield terminal, sessions, server.requests
        finally:
            try:
                if proc is not None and proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
            finally:
                os.close(master)
                server.shutdown()


class RestartSmokeTest(unittest.TestCase):
    def assert_linked_child(self, sessions, handoff):
        files = {path: [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
                 for path in sessions.glob("*.jsonl")}
        self.assertEqual(len(files), 2)
        children = [path for path, entries in files.items() if entries[0].get("parentSession")]
        self.assertEqual(len(children), 1)
        child = children[0]
        self.assertEqual(pathlib.Path(files[child][0]["parentSession"]), (files.keys() - {child}).pop())
        messages = [e["message"] for e in files[child] if e.get("message", {}).get("role") == "user"]
        self.assertEqual([m["content"] for m in messages], [[{"type": "text", "text": handoff}]])

    def test_generated_restart(self):
        with running_pi(stage=False, tool_lookup=True) as (tui, sessions, requests):
            tui.send(b"/restart\r")
            tui.expect("No conversation to transfer")
            tui.send(b"/restart --staged extra\r")
            tui.expect("no extra arguments")
            self.assertEqual(requests, [])
            tui.send(b"Synthetic parent conversation.\r")
            tui.expect("Stub parent turn complete.")
            tui.send(b"/restart smoke goal\r")
            tui.expect(CONSENT)
            tui.send(b"\x1b")
            tui.expect("conversation history was not sent")
            self.assertEqual(len(requests), 1)

            def generate():
                tui.send(f"/restart --debug --model draft/{DRAFT_MODEL} smoke goal\r".encode())
                tui.expect(CONSENT)
                tui.expect(f"draft/{DRAFT_MODEL}")
                tui.send(b"\r")
                tui.expect(REVIEW)
                tui.expect("Generated draft.")

            generate()
            tui.send(b"\x1b")
            generate()  # A second consent/review must still work in the parent.
            self.assertEqual(len(requests), 3)
            self.assertEqual(len(list(sessions.glob("*.jsonl"))), 1)
            tui.send(b" Approved.\r")
            tui.expect("Stub child turn complete.")
            self.assertEqual([history_request(req) for req in requests], [False, True, True, False, False])
            self.assertEqual([req["model"] for req in requests], [MODEL, DRAFT_MODEL, DRAFT_MODEL, MODEL, MODEL])
            self.assertIn("Synthetic parent conversation.", str(requests[1]["messages"]))
            self.assertIn("smallest known reproduction", str(requests[1]["messages"]))
            self.assertIn("smoke goal", str(requests[1]["messages"]))
            self.assertNotIn("Synthetic parent conversation.", str(requests[3]["messages"]))
            # The child recovered the sealed parent transcript through the tool.
            tool_reply = str(requests[4]["messages"])
            self.assertIn("Verbatim excerpts from the session this one replaced", tool_reply)
            self.assertIn("Synthetic parent conversation.", tool_reply)
            self.assert_linked_child(sessions, "Generated draft. Approved.")
            tui.send(b"/context-parent Synthetic parent conversation.\r")
            tui.expect("Parent excerpts")
            tui.expect("Synthetic parent conversation.")
            tui.send(b"\r")  # Submitting the preview must only close it.
            tui.send(b"/context-parent ABSENT-TOKEN\r")
            tui.expect("No matches on the recorded parent branch")
            self.assertEqual(len(requests), 5)
            self.assert_linked_child(sessions, "Generated draft. Approved.")

    def test_maximum_length_handoff_round_trips_through_review(self):
        self.assertEqual(len(LONG_DRAFT), 8_000)
        with running_pi(stage=False, long_draft=True) as (tui, sessions, requests):
            tui.send(b"Synthetic parent conversation.\r")
            tui.expect("Stub parent turn complete.")
            tui.send(b"/restart long draft goal\r")
            tui.expect(CONSENT)
            tui.send(b"\r")
            tui.expect(REVIEW)
            tui.send(b"\r")  # Submit the draft unchanged: no truncation, no edits.
            tui.expect("Stub child turn complete.")
            self.assert_linked_child(sessions, LONG_DRAFT)

    def test_staged_restart(self):
        with running_pi(stage=True, projection=True) as (tui, sessions, requests):
            tui.send(b"Stage a synthetic handoff.\r")
            tui.expect("Stub parent turn complete.")
            self.assertEqual(len(requests), 2)
            self.assertTrue(any(m["role"] == "tool" and "Handoff staged" in m["content"]
                                for m in requests[1]["messages"]))

            def review():
                tui.send(b"/restart --staged\r")
                tui.expect(REVIEW)
                tui.expect("Staged draft.")

            tui.send(b"/context\r")
            tui.expect("Context inspector")
            tui.expect("User messages:")
            tui.expect("Request projection: report only.")
            tui.expect("Handoff readiness")
            tui.expect("Handoff staged — /restart --staged")
            tui.send(b"\r")  # The preview must not send a prompt or consume the draft.
            tui.send(b"/context projection apply\r")
            tui.expect("Request projection: apply (this session only).")
            tui.send(b"/context projection off\r")
            tui.expect("Request projection: off (this session only).")
            review()
            tui.send(b"\x1b")
            review()  # Cancelling must preserve the draft without submitting it.
            self.assertEqual(len(requests), 2)
            self.assertEqual(len(list(sessions.glob("*.jsonl"))), 1)
            tui.send(b" Approved.\r")
            tui.expect("Stub child turn complete.")
            self.assertEqual([history_request(req) for req in requests], [False, False, False])
            self.assert_linked_child(sessions, "Staged draft. Approved.")


    def test_projection_changes_only_the_wire_request_and_can_be_reversed(self):
        with running_pi(stage=False, seed_projection=True, projection=True) as (tui, sessions, requests):
            original = next(sessions.glob("*.jsonl"))
            before = original.read_bytes()
            self.assertIn(b"PROJECTION_PRIVATE_MIDDLE_0;", before)

            def message_text(message):
                content = message.get("content")
                if isinstance(content, str):
                    return content
                return "".join(block["text"] for block in (content or []) if block.get("type") == "text")

            def send_and_capture(text):
                tui.send(f"{text}\r".encode())
                tui.expect("Stub parent turn complete.")
                request = requests[-1]
                self.assertEqual(message_text(request["messages"][-1]), text)
                return request["messages"]

            def old_result(messages):
                return next(message_text(m) for m in messages if m.get("tool_call_id") == "call_read_0")

            report = send_and_capture("Inspect the synthetic session in report mode.")
            self.assertIn("PROJECTION_PRIVATE_MIDDLE_0;", old_result(report))
            self.assertNotIn("[context projection]", json.dumps(report))
            tui.send(b"/context projection apply\r")
            tui.expect("Request projection: apply (this session only).")
            applied = send_and_capture("Inspect the synthetic session with projection applied.")
            self.assertIn("[context projection]", old_result(applied))
            self.assertNotIn("PROJECTION_PRIVATE_MIDDLE_0;", json.dumps(applied))
            self.assertIn("PROJECTION_PRIVATE_MIDDLE_31;", json.dumps(applied), "recent results stay verbatim")
            self.assertIn("Synthetic user turn 0", json.dumps(applied))
            self.assertIn("Synthetic assistant turn 0", json.dumps(applied))
            self.assertTrue(any("Do not infer missing details" in str(m.get("content"))
                                for m in applied if m["role"] in ("system", "developer")))
            tui.send(b"/context projection off\r")
            tui.expect("Request projection: off (this session only).")
            off = send_and_capture("Inspect the synthetic session with projection disabled.")
            self.assertEqual(old_result(off), old_result(report))
            self.assertNotIn("[context projection]", json.dumps(off))
            self.assertEqual(len(requests), 3)
            saved = original.read_bytes()
            self.assertTrue(saved.startswith(before), "all existing JSONL bytes must stay unchanged")
            self.assertNotIn(b"[context projection]", saved)

    def test_responses_projection_preserves_replay_items(self):
        with running_pi(stage=False, seed_projection=True, projection=True, api="openai-responses") as (tui, sessions, requests):
            original = next(sessions.glob("*.jsonl"))
            before = original.read_bytes()

            def send_and_capture(text):
                tui.send(f"{text}\r".encode())
                tui.expect("Stub Responses turn complete.")
                items = requests[-1]["input"]
                self.assertIn(text, json.dumps(items[-1]))
                calls = [item for item in items if item.get("type") == "function_call"
                         and item.get("call_id") == "call_read_0"]
                results = [item for item in items if item.get("type") == "function_call_output"
                           and item.get("call_id") == "call_read_0"]
                self.assertEqual(len(calls), 1)
                self.assertEqual(len(results), 1)
                self.assertEqual(calls[0]["id"], "fc_read_0")
                reasoning = [item for item in items if item.get("id") == "rs_read_0"]
                self.assertEqual(len(reasoning), 1)
                self.assertEqual(reasoning[0]["encrypted_content"], "synthetic-replay-only")
                return results[0]["output"]

            report = send_and_capture("Inspect Responses replay in report mode.")
            self.assertIn("PROJECTION_PRIVATE_MIDDLE_0;", json.dumps(report))
            tui.send(b"/context projection apply\r")
            tui.expect("Request projection: apply (this session only).")
            applied = send_and_capture("Inspect Responses replay with projection applied.")
            self.assertIn("[context projection]", json.dumps(applied))
            self.assertNotIn("PROJECTION_PRIVATE_MIDDLE_0;", json.dumps(applied))
            tui.send(b"/context projection off\r")
            tui.expect("Request projection: off (this session only).")
            off = send_and_capture("Inspect Responses replay with projection disabled.")
            self.assertEqual(off, report)
            self.assertEqual(len(requests), 3)
            self.assertTrue(original.read_bytes().startswith(before))


if __name__ == "__main__":
    unittest.main(verbosity=2)
