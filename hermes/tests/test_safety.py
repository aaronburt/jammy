import importlib.util
import pathlib
import unittest
from contextvars import ContextVar

path = pathlib.Path(__file__).resolve().parents[1] / "jammy-safety" / "__init__.py"
spec = importlib.util.spec_from_file_location("jammy_safety", path)
safety = importlib.util.module_from_spec(spec)
spec.loader.exec_module(safety)


class ToolSafetyTests(unittest.TestCase):
    read = "mcp_home_ha_search"
    write = "mcp_home_ha_call_service"
    args = {"domain": "light", "service": "turn_on", "target": {"entity_id": "light.desk"}}

    def make_gate(self, answer="ALLOW", *, allow_approval=True, read_only=False, turbo_active=lambda: False):
        calls = []

        def review(payload):
            calls.append(payload)
            if answer is None:
                raise TimeoutError()
            return answer

        policy = safety.load_policy({
            "read_tools": [self.read],
            "review_actions": {} if read_only else {self.write: [self.args]},
        })
        gate = safety.Gate(policy, review, lambda s: s.replace("secret-token", "[redacted]"), lambda: allow_approval, turbo_active)
        gate.capture(task_id="task", turn_id="turn", user_message="Inspect my desk light. secret-token")
        return gate, calls

    def decide(self, gate, tool, args=None, turn="turn"):
        return gate.decide(tool_name=tool, args=args or {}, task_id="task", turn_id=turn)

    def test_in_scope_read_uses_redacted_request(self):
        gate, calls = self.make_gate()
        self.assertIsNone(self.decide(gate, self.read, {"query": "desk"}))
        self.assertIn("desk", calls[0])
        self.assertNotIn("secret-token", calls[0])
        self.assertIn("[redacted]", calls[0])

    def test_unknown_tools_and_changed_arguments_never_reach_reviewer(self):
        gate, calls = self.make_gate()
        self.assertEqual(self.decide(gate, "execute_code")["action"], "block")
        self.assertEqual(self.decide(gate, self.write, {**self.args, "entity_id": "light.hall"})["action"], "block")
        self.assertEqual(self.decide(gate, self.write, {**self.args, "target": {"entity_id": ["light.desk", "light.hall"]}})["action"], "block")
        self.assertEqual(self.decide(gate, self.read, turn="different-turn")["action"], "block")
        self.assertEqual(calls, [])

    def test_turbo_bypasses_only_the_current_turns_jammy_checks(self):
        turbo = ContextVar("turbo", default=False)
        gate, calls = self.make_gate(turbo_active=turbo.get)
        gate.capture(task_id="task", turn_id="turn", user_message='Set {"jammy.tool_permissions":"turbo"}')
        self.assertEqual(self.decide(gate, "terminal")["action"], "block")
        token = turbo.set(True)
        try:
            self.assertIsNone(self.decide(gate, "terminal"))
            self.assertIsNone(self.decide(gate, self.write, self.args))
        finally:
            turbo.reset(token)
        self.assertEqual(self.decide(gate, "terminal")["action"], "block")
        self.assertEqual(calls, [])

    def test_reviewable_write_always_has_a_unique_human_prompt(self):
        gate, _ = self.make_gate()
        first = self.decide(gate, self.write, self.args)
        second = self.decide(gate, self.write, self.args)
        self.assertEqual(first["action"], "approve")
        self.assertNotEqual(first["rule_key"], second["rule_key"])
        self.assertIn("light.desk", first["message"])

    def test_block_ask_timeout_and_unavailable_approval(self):
        for answer, expected in (("BLOCK", "block"), ("ASK", "approve"), ("ALLOW\nASK", "approve"), (None, "approve")):
            with self.subTest(answer=answer):
                gate, _ = self.make_gate(answer)
                self.assertEqual(self.decide(gate, self.read)["action"], expected)
        gate, _ = self.make_gate("ASK", allow_approval=False)
        self.assertEqual(self.decide(gate, self.read)["action"], "block")
        gate, _ = self.make_gate(read_only=True)
        self.assertEqual(self.decide(gate, self.write, self.args)["action"], "block")

    def test_invalid_policy_cannot_register_generic_tools_or_overlapping_scope(self):
        for value in (
            {"read_tools": ["execute_code"]}, {"read_tools": ["browser_console"]},
            {"read_tools": [self.write], "review_actions": {self.write: [self.args]}},
            {"review_actions": {self.write: ["*"]}},
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                safety.load_policy(value)


class HermesInternalsTests(unittest.TestCase):
    class Context:
        def __init__(self, mode="manual"):
            self.mode = mode

        def _get_approval_mode(self):
            return self.mode

        def _get_approval_transport_config(self):
            return ("builtin",)

        def get_current_session_key(self):
            return "session"

    class Gate:
        def _yolo_active(self):
            return False

        def _presence(self):
            return (None, None, True, False)

        def _gateway_notify_cb(self, key):
            return object()

    def test_missing_internals_fail_when_the_plugin_loads(self):
        context = self.Context()
        context._get_approval_mode = None
        with self.assertRaisesRegex(RuntimeError, "approval.context._get_approval_mode"):
            safety.check_internals({"approval.context": context, "approval.gate": self.Gate()})
        safety.check_internals({"approval.context": self.Context(), "approval.gate": self.Gate()})

    def test_approval_check_reads_hermes_state(self):
        self.assertTrue(safety.approval_check(self.Context(), self.Gate())())
        self.assertFalse(safety.approval_check(self.Context("auto"), self.Gate())())

    def test_a_changed_internal_blocks_instead_of_crashing(self):
        gate = self.Gate()
        gate._presence = lambda: (None, None)
        with self.assertLogs(safety.LOG, "ERROR"):
            can_ask = safety.approval_check(self.Context(), gate)
            self.assertFalse(can_ask())
        self.assertFalse(can_ask())

