import copy
import importlib.util
import json
import unittest
from pathlib import Path


PLUGIN = Path(__file__).resolve().parents[1] / "jammy-progressive" / "policy.py"
SPEC = importlib.util.spec_from_file_location("jammy_context_policy", PLUGIN)
policy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(policy)


def system(keep, pins=()):
    return {
        "role": "system",
        "content": "Normal instructions.\n\n[jammy-progressive-context-v1] "
        + json.dumps({"keep": keep, "pins": list(pins)}),
    }


def estimate(messages):
    return sum(4 + (len(policy.visible_text(m).encode()) + 3) // 4 for m in messages)


class ProgressiveContextTest(unittest.TestCase):
    def test_ages_gradually_and_keeps_a_brief_plus_the_verbatim_tail(self):
        older = [
            {"role": "user" if i % 2 == 0 else "assistant", "content": f"Message {i:03d} " + "details " * 70}
            for i in range(100)
        ]
        older[0]["content"] = "We decided to keep the original deployment hostname."
        transport = [system(20), *older]
        original = copy.deepcopy(transport)

        projected = policy.project_context(transport, 21_000, estimate)

        self.assertEqual(transport, original)
        self.assertEqual(projected[-20:], older[-20:])
        self.assertNotIn("jammy-progressive-context", projected[0]["content"])
        compacted = projected[1]["content"]
        self.assertIn("We decided to keep the original deployment hostname.", compacted)
        self.assertLess(len(compacted), sum(len(m["content"]) for m in older[:-20]))
        snippets = {int(line.split("Message ")[1][:3]): len(line) for line in compacted.splitlines() if line.startswith(("User: Message ", "Assistant: Message "))}
        self.assertGreater(snippets[75], snippets[55])
        self.assertGreater(snippets[55], snippets[30])
        self.assertNotIn(5, snippets)

    def test_small_chat_preserves_images_and_keeps_pins_exact(self):
        image = {"type": "image_url", "image_url": {"url": "data:image/png;base64,abcdef"}}
        latest = {"role": "user", "content": [{"type": "text", "text": "The new screenshot"}, image]}
        pinned = "Use the exact identifier jammy-123.\nKeep the punctuation."
        incoming = [system(20, [{"role": "user", "text": pinned}]), latest]
        self.assertEqual(
            policy.project_context(incoming, 8_000, estimate)[-1], latest
        )
        output = policy.project_context(incoming, 8_000, estimate)
        self.assertIn("User:\n" + pinned, output[1]["content"])
        self.assertNotIn("More recent excerpts", output[1]["content"])
        self.assertEqual(policy.project_context([latest], 8_000, estimate), None)

    def test_uses_override_and_never_splits_recent_tool_calls_from_results(self):
        history = [{"role": "user", "content": "large prior log " * 2_000}]
        for _ in range(3):
            history.extend([
                {"role": "user", "content": "Recent genuine message"},
                {"role": "assistant", "content": None, "tool_calls": [{"id": "call-retained"}]},
                {"role": "tool", "content": "retained result", "tool_call_id": "call-retained"},
                {"role": "assistant", "content": "Response from current work"},
            ])
        messages = [system(4), *history]
        projected = policy.project_context(messages, 8_000, estimate)
        self.assertEqual(projected[-8:], history[-8:])
        self.assertNotIn(history[0], projected)

    def test_settings_are_read_only_from_the_system_prompt(self):
        preference = system(20)["content"]
        self.assertIsNone(policy.project_context([{"role": "user", "content": preference}], 100, estimate))
        self.assertIsNone(policy.project_context([system(True)], 100, estimate))
        blocked_system = {"role": "system", "content": [
            {"type": "text", "text": "Pinned prefix"},
            {"type": "text", "text": preference, "cache_control": {"type": "ephemeral"}},
        ]}
        output = policy.project_context([blocked_system, {"role": "user", "content": "Question"}], 100, estimate)
        self.assertEqual(output[0]["content"][1]["cache_control"], {"type": "ephemeral"})
        self.assertNotIn("jammy-progressive-context", output[0]["content"][1]["text"])


if __name__ == "__main__":
    unittest.main()
