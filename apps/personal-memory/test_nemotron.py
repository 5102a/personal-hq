"""The Nemotron template cache must never reuse a document or query state."""

import unittest

from workers import cache_question_tokens, optimize_nemotron


class RecordingTokenizer:
    def __init__(self):
        self.calls = []

    def apply_chat_template(self, messages, **options):
        self.calls.append((messages, options))
        return [len(self.calls)]


class NemotronTests(unittest.TestCase):
    def setUp(self):
        self.tokenizer = RecordingTokenizer()
        cache_question_tokens(self.tokenizer)

    def render(self, text="first", **changes):
        options = {
            "chat_template": "fixed",
            "decision_part": "question",
            "decision_content": text,
            "tokenize": True,
            "sanitize_control_tokens": True,
            "return_dict": False,
            "add_generation_prompt": False,
        }
        return self.tokenizer.apply_chat_template(
            [{"role": "user", "content": ""}], **(options | changes)
        )

    def test_fixed_suffix_reuse_requires_identical_options(self):
        first = self.render()
        first.append(42)
        self.assertEqual(self.render(), [1])
        self.assertEqual(self.render("second"), [2])
        self.assertEqual(self.render(chat_template="changed"), [3])
        self.assertEqual(self.render(add_generation_prompt=True), [4])
        self.assertEqual(self.render("third"), [5])
        self.assertEqual(self.render(), [6])

    def test_state_and_unknown_formats_are_never_cached(self):
        for change in (
            {"decision_part": "state"},
            {"decision_part": "full"},
            {"sanitize_control_tokens": False},
            {"tokenize": False},
            {"return_dict": True},
            {"decision_content": {"other": 7}},
        ):
            self.assertNotEqual(self.render(**change), self.render(**change))
        self.assertEqual(len(self.tokenizer.calls), 12)

    def test_unknown_model_keeps_default_path(self):
        optimize_nemotron(object())
