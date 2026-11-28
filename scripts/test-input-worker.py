"""Desktop-free tests for scripts/input-worker.py: a fake backend drives execute()."""
import contextlib
import base64
import importlib.util
import json
import os
from pathlib import Path
import queue
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

_spec = importlib.util.spec_from_file_location("input_worker", Path(__file__).with_name("input-worker.py"))
worker = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(worker)

ACCOUNT = "wxid_a_1234"


class FakeDesktop:
    def __init__(self, *, hooks=(), visible=True, active=False, drafts=None, cleared=True, file_ok=True, change_pid=False):
        self.hooks, self.visible, self.active = list(hooks), visible, active
        self.drafts = list(drafts if drafts is not None else [None, "你好"])
        self.cleared, self.file_ok, self.change_pid = cleared, file_ok, change_pid
        self.calls = []
        self.binds = 0
        self.foreground, self.mark = True, 0

    def bind(self, executable):
        self.binds += 1
        pid = 99 if self.change_pid and self.binds > 1 else 1
        return {"pid": pid, "version": "4.2.0.12", "databaseAccounts": [ACCOUNT], "hookModules": self.hooks, "visible": self.visible}

    def user_active(self, idle_ms):
        return self.active

    @contextlib.contextmanager
    def session(self):
        self.calls.append("session-start")
        try:
            yield
        finally:
            self.calls.append("session-end")

    def activate(self): self.calls.append("activate")
    def open_chat(self, name): self.calls.append(("open", name))
    def cancel_search(self): self.calls.append("cancel-search")
    def draft(self):
        self.calls.append("draft")
        return self.drafts.pop(0) if self.drafts else None
    def paste_text(self, text): self.calls.append(("paste", text))
    def paste_file(self, path): self.calls.append(("paste-file", path))
    def file_staged(self, path): return self.file_ok
    def assert_foreground(self):
        if not self.foreground:
            raise worker.InputError("INPUT_FOREGROUND_CHANGED")
        self.calls.append("foreground-ok")
    def input_mark(self): return self.mark
    def yield_to_user(self): self.calls.append("yield")
    def submit(self, key): self.calls.append(("submit", key))
    def input_cleared(self): return self.cleared
    def discard_input(self): self.calls.append("discard")

    def file_version(self, executable): return "4.2.0.12"
    def instances(self, executable): return {"same": 1, "others": []}

DESKTOP_LOCK = "Local\\WeChatAgent-Input-Sender-v1"


class FakeCable:
    """The audio route: countable opens and closes, and a device that can disappear."""
    def __init__(self, *, ready=True, problem="", system="physical"):
        self.ready, self.problem, self.fail, self.system = ready, problem, None, system
        self.checks = self.opened = self.closed = self.played = 0

    def device(self):
        self.checks += 1
        if not self.ready:
            raise worker.VoiceOutputError("VOICE_CABLE_NOT_READY")
        return 0

    @contextlib.contextmanager
    def prepare(self, pcm):
        self.device()
        self.opened += 1
        try:
            yield self.play
        finally:
            self.closed += 1

    def play(self, guard):
        self.played += 1
        if self.fail:
            raise worker.VoiceOutputError(self.fail)
        guard()

    def describe(self):
        cable = self.system == "cable"
        name = "CABLE Output" if cable else "麦克风 (Realtek(R) Audio)"
        return {"playback": {"expected": "CABLE Input", "count": 1}, "capture": {"expected": "CABLE Output", "count": 1},
                "defaultCapture": {"name": name, "cable": cable}, "defaultCommunications": {"name": name, "cable": cable},
                "problem": self.problem, "systemRoute": self.system}

    def self_check(self):
        if not self.ready:
            raise worker.VoiceOutputError("VOICE_CABLE_NOT_READY")
        return {"heard": True, "level": 0.17, "expectedLevel": 0.1726, "toneMs": 500}


class RecordingDesktop(FakeDesktop):
    """FakeDesktop running the real key-hold loop of WindowsInput.record_voice."""
    record_voice = worker.WindowsInput.record_voice
    _release_record_key = worker.WindowsInput._release_record_key

    def __init__(self, **options):
        super().__init__(**options)
        self.modifier = self.key_stuck = False
        self.while_recording = None
        self.user32 = SimpleNamespace(GetAsyncKeyState=self.key_state)

    def key_state(self, key):
        return 0x8000 if key in (0x10, 0x11, 0x12) and self.modifier or key == 0xA5 and self.key_stuck else 0

    def _keys(self, steps):
        for key, down in steps:
            self.calls.append("key-down" if down else "key-up")

    def _last_input(self):
        # The first read is the tick taken right after the key went down.
        if "key-down" in self.calls and self.while_recording and not getattr(self, "interrupted", False) and getattr(self, "armed", False):
            self.interrupted = True
            self.while_recording()
        self.armed = "key-down" in self.calls
        return self.mark

    def file_version(self, executable):
        return "4.2.0.12"


class FakeAudio:
    """The part of winmm that lists devices and names the default microphone."""
    def __init__(self, outputs, inputs, default=0, communications=None):
        self.outputs, self.inputs = outputs, inputs
        self.defaults = {0x2000 + 21: default, 0x2000 + 23: default if communications is None else communications}

    def waveOutGetNumDevs(self): return len(self.outputs)
    def waveInGetNumDevs(self): return len(self.inputs)
    def waveOutGetDevCapsW(self, index, caps, size): caps._obj.name = self.outputs[index]; return 0
    def waveInGetDevCapsW(self, index, caps, size): caps._obj.name = self.inputs[index]; return 0

    def waveInMessage(self, handle, query, device, flags):
        if self.defaults[query] is None:
            return 1
        device._obj.value = self.defaults[query]
        return 0


class WorkerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "config").mkdir()
        (self.root / "client").mkdir()
        self.config = {
            "runtime": {"sender": "wechat-input"},
            "input": {"wechatExecutable": str(self.root / "client" / "Weixin.exe"), "sendKey": "enter"},
            "wechat": {"whitelist": {"private": ["123"], "groups": ["456"]}},
        }
        self.save()

    def tearDown(self):
        self.tmp.cleanup()

    def save(self):
        (self.root / "config" / "wechatagent.json").write_text(json.dumps(self.config), encoding="utf-8")

    def run_text(self, desktop, **request):
        payload = {"operation": "text", "account": ACCOUNT, "kind": "private", "target": "123", "name": "小明", "text": "你好", **request}
        return worker.execute(self.root, payload, desktop)

    def assertCode(self, code, fn, *, attempted=False, retryable=False):
        with self.assertRaises(worker.InputError) as caught:
            fn()
        self.assertEqual(caught.exception.code, code)
        self.assertEqual(caught.exception.attempted, attempted)
        self.assertEqual(caught.exception.retryable, retryable)

    def test_successful_send_checks_before_and_after_paste(self):
        desktop = FakeDesktop()
        self.assertEqual(self.run_text(desktop), {"ret": 0, "submitted": True, "receiptRequired": True})
        self.assertEqual(desktop.calls, ["session-start", "activate", ("open", "小明"), "draft", ("paste", "你好"), "draft",
                                         "foreground-ok", ("submit", "enter"), "session-end"])

    def test_health_never_touches_the_desktop(self):
        desktop = FakeDesktop()
        health = worker.execute(self.root, {"operation": "health", "account": ACCOUNT.upper()}, desktop)
        self.assertEqual((health["backend"], health["ocr"], health["mouse"], health["hookLoaded"], health["ready"]), ("wechat-input", False, False, False, True))
        self.assertEqual(desktop.calls, [])

    def test_voice_requires_explicit_opt_in_and_only_accepts_filehelper(self):
        payload = {"operation": "voice", "account": ACCOUNT, "kind": "private", "target": "123", "wxid": "filehelper",
                   "name": "文件传输助手", "pcmBase64": base64.b64encode(bytes(3200)).decode()}
        desktop = FakeDesktop()
        self.assertCode("INPUT_VOICE_UNSUPPORTED", lambda: worker.execute(self.root, payload, desktop))
        self.config["input"]["voiceSend"] = True
        self.save()
        self.assertCode("INPUT_VOICE_FILEHELPER_ONLY",
                        lambda: worker.execute(self.root, {**payload, "name": "好友"}, desktop))
        self.assertEqual(desktop.calls, [])
        cable = Mock()
        playback = Mock()
        cable.prepare.side_effect = lambda _: contextlib.nullcontext(playback)
        desktop = FakeDesktop(drafts=[None])
        desktop.record_voice = Mock(side_effect=lambda play, duration, guard: play(guard))
        with patch.object(worker, "VoiceCable", return_value=cable):
            self.assertTrue(worker.execute(self.root, payload, desktop)["submitted"])
        self.assertEqual(desktop.record_voice.call_args.args[1], 0.1)
        playback.assert_called_once()

    def test_voice_always_releases_record_key_when_playback_is_interrupted(self):
        desktop = worker.WindowsInput.__new__(worker.WindowsInput)
        desktop.user32 = SimpleNamespace(GetAsyncKeyState=lambda _: 0)
        desktop._last_input = lambda: 100  # the tick itself, as GetLastInputInfo reports it
        desktop._keys = Mock()
        play = Mock(side_effect=worker.VoiceOutputError("VOICE_CABLE_PLAYBACK_FAILED"))
        with patch.object(worker.time, "sleep"):
            self.assertCode("VOICE_CABLE_PLAYBACK_FAILED",
                            lambda: desktop.record_voice(play, 1, lambda: None), attempted=True)
        self.assertEqual([call.args[0] for call in desktop._keys.call_args_list],
                         [[("right_alt", True)], [("right_alt", False)]])

    def test_hooked_or_proxy_clients_are_refused(self):
        self.assertCode("INPUT_CLIENT_HAS_HOOK", lambda: self.run_text(FakeDesktop(hooks=["wechatagent-text-4.2.0.12.dll"])))
        (self.root / "client" / "version.dll").write_bytes(b"")
        self.assertCode("INPUT_CLIENT_HAS_PROXY_DLL", lambda: self.run_text(FakeDesktop()))

    def test_permission_pause_and_user_activity_stop_before_any_keystroke(self):
        desktop = FakeDesktop()
        self.assertCode("INPUT_TARGET_NOT_ALLOWED", lambda: self.run_text(desktop, target="999"))
        self.assertCode("INPUT_TARGET_NOT_ALLOWED", lambda: self.run_text(desktop, kind="group"))
        self.assertCode("INPUT_USER_ACTIVE", lambda: self.run_text(FakeDesktop(active=True)), retryable=True)
        self.assertCode("INPUT_WINDOW_NOT_VISIBLE", lambda: self.run_text(FakeDesktop(visible=False)))
        self.config["input"]["paused"] = True
        self.save()
        self.assertCode("INPUT_PAUSED", lambda: self.run_text(desktop), retryable=True)
        self.assertEqual(desktop.calls, [])
        self.assertCode("INPUT_ACCOUNT_MISMATCH", lambda: worker.execute(self.root, {"operation": "health", "account": "other"}, FakeDesktop()))

    def test_a_user_draft_is_left_untouched(self):
        desktop = FakeDesktop(drafts=["我还没写完"])
        self.assertCode("INPUT_DRAFT_PRESENT", lambda: self.run_text(desktop))
        self.assertNotIn("discard", desktop.calls)
        self.assertFalse(any(isinstance(call, tuple) and call[0] in ("paste", "submit") for call in desktop.calls))

    def test_search_without_result_closes_search_and_stops(self):
        desktop = FakeDesktop(drafts=["小明"])
        self.assertCode("INPUT_TARGET_NOT_FOUND", lambda: self.run_text(desktop))
        self.assertIn("cancel-search", desktop.calls)
        self.assertNotIn("discard", desktop.calls)

    def test_mismatched_paste_is_discarded_and_never_submitted(self):
        desktop = FakeDesktop(drafts=[None, "你"])
        # Cleared and checked after each try; nothing submitted, so a later attempt may succeed.
        self.assertCode("INPUT_CONTENT_MISMATCH", lambda: self.run_text(desktop), retryable=True)
        self.assertEqual(desktop.calls.count("discard"), 2)
        self.assertFalse(any(isinstance(call, tuple) and call[0] == "submit" for call in desktop.calls))

    def test_an_ansi_converted_paste_is_cleared_pasted_again_and_sent_when_it_reads_back_right(self):
        text = "好呀，等你哦 \uff61\u2022\u3145\u2022\uff61 \u2661"
        lossy = worker.ansi_copy(text)
        self.assertNotEqual(lossy, text)  # the kaomoji does not survive the ANSI code page
        self.assertEqual(worker.mismatch_kind(text, lossy), "ansi")
        self.assertEqual((worker.mismatch_kind(text, None), worker.mismatch_kind(text, ""), worker.mismatch_kind(text, text[:3]),
                          worker.mismatch_kind(text, "别的")),
                         ("empty", "empty", "partial", "other"))
        # First paste arrives converted, the input is cleared and confirmed empty, the second paste is right.
        desktop = FakeDesktop(drafts=[None, lossy, None, text])
        self.assertEqual(self.run_text(desktop, text=text), {"ret": 0, "submitted": True, "receiptRequired": True})
        self.assertEqual(desktop.calls, ["session-start", "activate", ("open", "小明"), "draft", ("paste", text), "draft", "discard", "draft",
                                         ("paste", text), "draft", "foreground-ok", ("submit", "enter"), "session-end"])
        # Converted twice: not sent, and the reason is kept without the text.
        desktop = FakeDesktop(drafts=[None, lossy, None, lossy, None])
        with self.assertRaises(worker.InputError) as caught:
            self.run_text(desktop, text=text)
        error = caught.exception
        self.assertEqual((error.code, error.attempted, error.retryable), ("INPUT_CONTENT_MISMATCH", False, True))
        self.assertEqual(error.detail, {"mismatch": ["ansi", "ansi"], "expectedLength": len(text)})
        self.assertEqual(worker.failure(error)["detail"], error.detail)
        self.assertNotIn(text, json.dumps(worker.failure(error), ensure_ascii=False))
        self.assertFalse(any(isinstance(call, tuple) and call[0] == "submit" for call in desktop.calls))

    def test_text_that_cannot_be_cleared_is_reported_instead_of_left_silently(self):
        # The input box still holds the pasted text after the clear.
        desktop = FakeDesktop(drafts=[None, "你", "你"])
        self.assertCode("INPUT_DISCARD_FAILED", lambda: self.run_text(desktop))
        self.assertEqual(desktop.calls.count(("paste", "你好")), 1)  # no second paste on top of it

        class Unfocused(FakeDesktop):
            def discard_input(inner):
                inner.calls.append("discard")
                raise worker.InputError("INPUT_FOREGROUND_CHANGED")
        # The window was switched away after the paste: the text cannot be removed.
        desktop = Unfocused(change_pid=True)
        with self.assertRaises(worker.InputError) as caught:
            self.run_text(desktop)
        self.assertEqual((caught.exception.code, caught.exception.attempted, caught.exception.retryable), ("INPUT_DISCARD_FAILED", False, False))
        self.assertEqual(caught.exception.detail, {"after": "INPUT_ACCOUNT_CHANGED"})
        self.assertFalse(any(isinstance(call, tuple) and call[0] == "submit" for call in desktop.calls))
        # A clear that works keeps the original reason.
        self.assertCode("INPUT_ACCOUNT_CHANGED", lambda: self.run_text(FakeDesktop(change_pid=True)))

    def test_changes_after_paste_are_rechecked_before_submit(self):
        desktop = FakeDesktop(change_pid=True)
        self.assertCode("INPUT_ACCOUNT_CHANGED", lambda: self.run_text(desktop))
        self.assertIn("discard", desktop.calls)

        class Revoking(FakeDesktop):
            def paste_text(inner, text):
                super().paste_text(text)
                self.config["wechat"]["whitelist"]["private"] = []
                self.save()
        revoking = Revoking()
        self.assertCode("INPUT_TARGET_NOT_ALLOWED", lambda: self.run_text(revoking))
        self.assertIn("discard", revoking.calls)

    def test_submit_without_cleared_input_is_attempted_and_receipt_only(self):
        desktop = FakeDesktop(cleared=False)
        self.assertCode("INPUT_SUBMIT_UNCONFIRMED", lambda: self.run_text(desktop), attempted=True)
        self.assertNotIn("discard", desktop.calls)

    def test_crlf_text_matches_after_round_trip_and_ctrl_enter_is_used(self):
        self.config["input"]["sendKey"] = "ctrl-enter"
        self.save()
        desktop = FakeDesktop(drafts=[None, "第一行\r\n第二行"])
        self.run_text(desktop, text="第一行\n第二行")
        self.assertIn(("submit", "ctrl-enter"), desktop.calls)

    def test_files_must_come_from_the_outbox_and_not_be_media(self):
        outbox = self.root / "state" / "files" / "outgoing"
        outbox.mkdir(parents=True)
        document = outbox / "a.pdf"
        document.write_bytes(b"pdf")
        import hashlib
        md5 = hashlib.md5(b"pdf").hexdigest()
        base = {"operation": "file", "account": ACCOUNT, "kind": "private", "target": "123", "name": "小明", "size": 3, "md5": md5}
        desktop = FakeDesktop(drafts=[None])
        self.assertEqual(worker.execute(self.root, {**base, "path": str(document)}, desktop)["submitted"], True)
        self.assertIn(("paste-file", str(document.resolve())), desktop.calls)
        image = outbox / "a.png"
        image.write_bytes(b"pdf")
        self.assertCode("INPUT_MEDIA_UNSUPPORTED", lambda: worker.execute(self.root, {**base, "path": str(image)}, FakeDesktop()))
        outside = self.root / "a.pdf"
        outside.write_bytes(b"pdf")
        self.assertCode("INPUT_FILE_OUTSIDE_OUTBOX", lambda: worker.execute(self.root, {**base, "path": str(outside)}, FakeDesktop()))
        self.assertCode("INPUT_FILE_CHANGED", lambda: worker.execute(self.root, {**base, "path": str(document), "md5": "0" * 32}, FakeDesktop()))
        self.assertCode("INPUT_CONTENT_MISMATCH", lambda: worker.execute(self.root, {**base, "path": str(document)}, FakeDesktop(drafts=[None], file_ok=False)))

    def test_open_dry_run_never_pastes_or_submits(self):
        desktop = FakeDesktop(drafts=[None])
        self.assertEqual(self.run_text(desktop, operation="open"), {"opened": True, "draftPresent": False, "submitted": False})
        self.assertEqual(desktop.calls, ["session-start", "activate", ("open", "小明"), "draft", "session-end"])
        self.assertCode("INPUT_TARGET_NOT_FOUND", lambda: self.run_text(FakeDesktop(drafts=["小明"]), operation="open"))

    def test_hook_module_and_window_helpers(self):
        client = str(self.root / "client")
        self.assertEqual(worker.hook_modules([client + "\\Weixin.dll", "C:\\x\\wechatagent-text-4.2.0.12.dll"], client), ["wechatagent-text-4.2.0.12.dll"])
        self.assertEqual(worker.hook_modules([client + "\\version.dll", "C:\\Windows\\System32\\version.dll"], client), ["version.dll"])
        self.assertEqual(worker.hook_modules(["C:\\Windows\\System32\\version.dll"], client), [])
        rows = [(1, 7, ["a"]), (2, 7, ["a"])]
        self.assertEqual(worker.main_window_candidates(rows, lambda hwnd: hwnd == 2, lambda hwnd: ""), [(2, 7, ["a"])])
        self.assertEqual(worker.main_window_candidates(rows, lambda hwnd: True, lambda hwnd: "微信" if hwnd == 1 else "图片"), [(1, 7, ["a"])])
        self.assertEqual(len(worker.main_window_candidates(rows, lambda hwnd: True, lambda hwnd: "微信")), 2)

    # --- consecutive text segments in one foreground session -----------------
    def segment(self, text, hold=True, **request):
        return {"operation": "text", "account": ACCOUNT, "kind": "private", "target": "123", "name": "小明", "text": text,
                **({"hold": True, "holdMs": 5000} if hold else {}), **request}

    def run_batch(self, desktop, requests, before_next=lambda answered: None):
        """Feed requests the way the sender does: the next one only after the previous answer."""
        requests, answers, waits = list(requests), [], []
        def receive(seconds):
            waits.append(seconds)
            before_next(len(answers))
            return requests.pop(0) if requests else None
        worker.text_batch(self.root, requests.pop(0), desktop, receive, answers.append)
        return answers, requests, waits

    def count(self, desktop, name):
        return sum(1 for call in desktop.calls if call == name or isinstance(call, tuple) and call[0] == name)

    def test_three_segments_activate_search_and_restore_once(self):
        desktop = FakeDesktop(drafts=[None, "一", None, "二", None, "三"])
        answers, left, waits = self.run_batch(desktop, [self.segment("一"), self.segment("二"), self.segment("三", hold=False)])
        self.assertEqual(answers, [{"ok": True, "data": {"ret": 0, "submitted": True, "receiptRequired": True}}] * 3)
        self.assertEqual([self.count(desktop, name) for name in ("session-start", "activate", "open", "submit", "session-end")], [1, 1, 1, 3, 1])
        self.assertEqual([call for call in desktop.calls if isinstance(call, tuple) and call[0] == "paste"], [("paste", "一"), ("paste", "二"), ("paste", "三")])
        self.assertEqual(desktop.calls[:3], ["session-start", "activate", ("open", "小明")])
        self.assertEqual(desktop.calls[-1], "session-end")
        # Later segments check the foreground and the input box again before pasting.
        second = desktop.calls[desktop.calls.index(("submit", "enter")) + 1:]
        self.assertEqual(second[:4], ["foreground-ok", "draft", ("paste", "二"), "draft"])
        self.assertEqual(left, [])
        self.assertTrue(all(0 < seconds <= 5 for seconds in waits))

    def test_no_next_segment_restores_once_and_a_hold_is_bounded(self):
        desktop = FakeDesktop()
        answers, _, waits = self.run_batch(desktop, [self.segment("你好", holdMs=10 ** 9)])
        self.assertEqual(len(answers), 1)
        self.assertEqual([self.count(desktop, name) for name in ("activate", "open", "submit", "session-end")], [1, 1, 1, 1])
        self.assertEqual(waits, [waits[0]])
        self.assertLessEqual(waits[0], worker.BATCH_WAIT_SECONDS[1])
        # The segment limit ends a batch even when every segment asks to hold.
        many = FakeDesktop(drafts=[item for index in range(30) for item in (None, str(index))])
        answers, left, _ = self.run_batch(many, [self.segment(str(index)) for index in range(30)])
        self.assertEqual(len(answers), worker.BATCH_SEGMENTS)
        self.assertEqual(len(left), 30 - worker.BATCH_SEGMENTS)
        self.assertEqual([self.count(many, name) for name in ("activate", "submit", "session-end")], [1, worker.BATCH_SEGMENTS, 1])

    def test_switching_window_after_the_first_segment_stops_the_rest(self):
        desktop = FakeDesktop(drafts=[None, "一"])
        def switch_away(answered):
            desktop.foreground, desktop.mark = False, 7
        answers, left, _ = self.run_batch(desktop, [self.segment("一"), self.segment("二"), self.segment("三", hold=False)], switch_away)
        self.assertEqual([answer["ok"] for answer in answers], [True, False])
        self.assertEqual(answers[1], {"ok": False, "code": "INPUT_FOREGROUND_CHANGED", "attempted": False, "retryable": False})
        self.assertEqual([self.count(desktop, name) for name in ("activate", "open", "paste", "submit", "session-end")], [1, 1, 1, 1, 1])
        self.assertEqual(len(left), 1)  # the third segment is never read

    def test_user_input_or_a_draft_between_segments_stops_without_touching_it(self):
        typing = FakeDesktop(drafts=[None, "一"])
        def type_something(answered):
            typing.mark = 9
        answers, _, _ = self.run_batch(typing, [self.segment("一"), self.segment("二", hold=False)], type_something)
        self.assertEqual(answers[1], {"ok": False, "code": "INPUT_USER_ACTIVE", "attempted": False, "retryable": True})
        after = typing.calls[typing.calls.index(("submit", "enter")) + 1:]
        self.assertEqual(after, ["foreground-ok", "yield", "session-end"])  # no clipboard, no keystroke

        draft = FakeDesktop(drafts=[None, "一", "我还没写完"])
        answers, _, _ = self.run_batch(draft, [self.segment("一"), self.segment("二", hold=False)])
        self.assertEqual(answers[1]["code"], "INPUT_DRAFT_PRESENT")
        self.assertNotIn("discard", draft.calls)
        self.assertIn("yield", draft.calls)
        self.assertEqual([self.count(draft, name) for name in ("paste", "submit", "session-end")], [1, 1, 1])

    def test_revoked_permission_pause_or_backend_change_stops_before_the_next_segment(self):
        def revoke(): self.config["wechat"]["whitelist"]["private"] = []
        def pause(): self.config["input"]["paused"] = True
        def other_backend(): self.config["runtime"]["sender"] = "wechat-hook"
        for change, code, retryable in ((revoke, "INPUT_TARGET_NOT_ALLOWED", False), (pause, "INPUT_PAUSED", True), (other_backend, "INPUT_BACKEND_CHANGED", False)):
            self.tearDown()
            self.setUp()
            desktop = FakeDesktop(drafts=[None, "一"])
            def apply(answered, change=change):
                change()
                self.save()
            answers, _, _ = self.run_batch(desktop, [self.segment("一"), self.segment("二"), self.segment("三", hold=False)], apply)
            self.assertEqual(answers[1], {"ok": False, "code": code, "attempted": False, "retryable": retryable})
            self.assertEqual([self.count(desktop, name) for name in ("paste", "submit", "session-end")], [1, 1, 1])
            self.assertEqual(desktop.calls[-1], "session-end")

    def test_an_unconfirmed_submit_ends_the_batch_as_attempted(self):
        class Sticky(FakeDesktop):
            def input_cleared(inner):
                return inner.count_submits() < 2
            def count_submits(inner):
                return sum(1 for call in inner.calls if isinstance(call, tuple) and call[0] == "submit")
        desktop = Sticky(drafts=[None, "一", None, "二"])
        answers, left, _ = self.run_batch(desktop, [self.segment("一"), self.segment("二"), self.segment("三", hold=False)])
        self.assertEqual(answers[1], {"ok": False, "code": "INPUT_SUBMIT_UNCONFIRMED", "attempted": True, "retryable": False})
        self.assertEqual([self.count(desktop, name) for name in ("submit", "session-end")], [2, 1])
        self.assertNotIn("discard", desktop.calls)
        self.assertEqual(len(left), 1)

    def test_health_inside_a_batch_never_touches_the_desktop(self):
        desktop = FakeDesktop(drafts=[None, "一", None, "二"])
        health = {"operation": "health", "account": ACCOUNT}
        answers, _, _ = self.run_batch(desktop, [self.segment("一"), health, {"operation": "health", "account": "other"}, self.segment("二", hold=False)])
        self.assertEqual([answer["ok"] for answer in answers], [True, True, False, True])
        self.assertEqual(answers[1]["data"]["backend"], "wechat-input")
        self.assertEqual(answers[2]["code"], "INPUT_ACCOUNT_MISMATCH")
        self.assertEqual([self.count(desktop, name) for name in ("activate", "open", "submit", "session-end")], [1, 1, 2, 1])

    def test_another_chat_in_the_same_session_is_searched_again(self):
        self.config["wechat"]["whitelist"]["private"].append("789")
        self.save()
        desktop = FakeDesktop(drafts=[None, "一", None, "二"])
        answers, _, _ = self.run_batch(desktop, [self.segment("一"), self.segment("二", hold=False, target="789", name="小红")])
        self.assertEqual([answer["ok"] for answer in answers], [True, True])
        self.assertEqual([call for call in desktop.calls if isinstance(call, tuple) and call[0] == "open"], [("open", "小明"), ("open", "小红")])
        self.assertEqual([self.count(desktop, name) for name in ("activate", "session-start", "session-end")], [2, 1, 1])
        busy = FakeDesktop(drafts=[None, "一"])
        def become_active(answered):
            busy.active = True
        answers, _, _ = self.run_batch(busy, [self.segment("一"), self.segment("二", hold=False, target="789", name="小红")], become_active)
        self.assertEqual(answers[1]["code"], "INPUT_USER_ACTIVE")
        self.assertEqual(self.count(busy, "open"), 1)

    def serve(self, desktop, script):
        """Run the worker's main() with a pipe as stdin; script(send, answer) plays the sender."""
        read_fd, write_fd = os.pipe()
        answers, seen = queue.Queue(), []

        class Output:
            def write(inner, text):
                for line in text.splitlines():
                    answers.put(json.loads(line))
            def flush(inner):
                pass

        def sender():
            with os.fdopen(write_fd, "wb", buffering=0) as pipe:
                def send(request):
                    pipe.write(json.dumps(request).encode("utf-8") + b"\n")
                def answer():
                    seen.append(answers.get(timeout=5))
                    return seen[-1]
                script(send, answer)
        thread = threading.Thread(target=sender)
        patches = (patch.object(worker, "WindowsInput", lambda: desktop), patch.object(worker, "watch_parent", lambda *args: None),
                   patch.object(sys, "stdout", Output()), patch.object(sys, "argv", ["input-worker.py", "--workspace", str(self.root), "--parent-pid", "1"]))
        with os.fdopen(read_fd, "rb") as pipe, contextlib.ExitStack() as stack:
            for item in (*patches, patch.object(sys, "stdin", SimpleNamespace(buffer=pipe, fileno=pipe.fileno))):
                stack.enter_context(item)
            thread.start()
            result = worker.main()
            thread.join(5)
        return result, seen

    def test_the_worker_process_serves_a_batch_line_by_line(self):
        desktop = FakeDesktop(drafts=[None, "一", None, "二"])
        def three(send, answer):
            send(self.segment("一"))
            self.assertTrue(answer()["ok"])
            self.assertNotIn("session-end", desktop.calls)  # answered while the chat stays open
            send({"operation": "health", "account": ACCOUNT})
            self.assertEqual(answer()["data"]["integration"], "WeChatAgent-Input-1")
            send(self.segment("二", hold=False))
            self.assertTrue(answer()["ok"])
            self.assertEqual(desktop.calls[-1], "session-end")  # restored before the last answer
        result, seen = self.serve(desktop, three)
        self.assertIs(result, worker.BATCH_DONE)
        self.assertEqual(len(seen), 3)
        self.assertEqual([self.count(desktop, name) for name in ("activate", "open", "submit", "session-end")], [1, 1, 2, 1])

    def test_release_or_a_closed_pipe_ends_a_waiting_batch_with_one_restore(self):
        for ending in ({"operation": "release"}, None):
            desktop = FakeDesktop()
            def script(send, answer, ending=ending):
                send(self.segment("你好"))
                self.assertTrue(answer()["ok"])
                if ending:
                    send(ending)
            result, seen = self.serve(desktop, script)
            self.assertIs(result, worker.BATCH_DONE)
            self.assertEqual(len(seen), 1)
            self.assertEqual([self.count(desktop, name) for name in ("submit", "session-end")], [1, 1])

    def test_a_single_request_still_returns_its_result_to_the_caller(self):
        desktop = FakeDesktop()
        result, seen = self.serve(desktop, lambda send, answer: send(self.segment("你好", hold=False)))
        self.assertEqual(result, {"ret": 0, "submitted": True, "receiptRequired": True})
        self.assertEqual(seen, [])

    # --- foreground voice: diagnosis, audio check, recording and its interruptions ---
    VOICE = {"operation": "voice", "account": ACCOUNT, "kind": "private", "target": "123", "wxid": "filehelper",
             "name": "文件传输助手", "pcmBase64": base64.b64encode(bytes(32000)).decode()}

    def enable_voice(self):
        self.config["input"]["voiceSend"] = True
        self.save()

    def run_voice(self, desktop, cable, cancelled=lambda: False):
        with patch.object(worker, "VoiceCable", return_value=cable), patch.object(worker, "VOICE_GUARD_SECONDS", 0), \
                patch.object(worker.time, "sleep"):
            return worker.execute(self.root, dict(self.VOICE), desktop, cancelled)

    def test_voice_diagnosis_reports_each_item_and_touches_nothing(self):
        self.config["runtime"]["sender"] = "wechat-hook"  # works before the backend is switched
        self.save()
        desktop, cable = FakeDesktop(), FakeCable()
        with patch.object(worker, "VoiceCable", return_value=cable):
            report = worker.execute(self.root, {"operation": "voice-diagnose"}, desktop)
        self.assertEqual((report["backend"], report["enabled"], report["paused"], report["recordKey"], report["requiredVersion"]),
                         ("wechat-hook", False, False, "right-alt", "4.2.0.12"))
        executable = str((self.root / "client" / "Weixin.exe").resolve())
        self.assertEqual(report["client"], {"version": "4.2.0.12", "executable": executable, "instances": {"same": 1, "others": []},
                                            "accounts": [ACCOUNT], "visible": True, "hookLoaded": False, "running": True})
        self.assertEqual((report["audio"]["problem"], report["audio"]["systemRoute"]), ("", "physical"))
        self.assertEqual(report["route"], {"state": "unverified", "systemRoute": "physical"})
        self.assertEqual((desktop.calls, cable.opened, cable.checks), ([], 0, 0))

        class NotRunning(FakeDesktop):
            def bind(inner, executable):
                raise worker.InputError("INPUT_WECHAT_NOT_RUNNING")
        with patch.object(worker, "VoiceCable", return_value=FakeCable(problem="VOICE_CABLE_CAPTURE_MISSING")):
            report = worker.execute(self.root, {"operation": "voice-diagnose"}, NotRunning())
        self.assertEqual(report["client"], {"version": "4.2.0.12", "executable": executable, "instances": {"same": 1, "others": []},
                                            "error": "INPUT_WECHAT_NOT_RUNNING"})
        self.assertEqual(report["audio"]["problem"], "VOICE_CABLE_CAPTURE_MISSING")
        self.assertEqual(report["route"], {"state": "unverified", "systemRoute": "physical"})
        with patch.object(worker, "VoiceCable", side_effect=OSError("no audio api")):
            self.assertEqual(worker.execute(self.root, {"operation": "voice-diagnose"}, FakeDesktop())["audio"], {"problem": "VOICE_AUDIO_API_UNAVAILABLE"})

    def test_audio_check_needs_no_wechat_and_sends_nothing(self):
        desktop = FakeDesktop()
        with patch.object(worker, "VoiceCable", return_value=FakeCable()):
            self.assertEqual(worker.execute(self.root, {"operation": "voice-check"}, desktop),
                             {"audio": {"heard": True, "level": 0.17, "expectedLevel": 0.1726, "toneMs": 500}})
        self.assertEqual((desktop.calls, desktop.binds), ([], 0))
        with patch.object(worker, "VoiceCable", return_value=FakeCable(ready=False)):
            self.assertCode("VOICE_CABLE_NOT_READY", lambda: worker.execute(self.root, {"operation": "voice-check"}, desktop))

    def test_health_says_why_voice_is_unavailable(self):
        self.enable_voice()
        class Old(FakeDesktop):
            def bind(inner, executable):
                return {**super().bind(executable), "version": "4.1.10.27"}
        self.assertEqual(worker.execute(self.root, {"operation": "health", "account": ACCOUNT}, Old())["voiceSendError"], "INPUT_VOICE_VERSION_UNSUPPORTED")
        with patch.object(worker, "VoiceCable", return_value=FakeCable(ready=False)):
            health = worker.execute(self.root, {"operation": "health", "account": ACCOUNT}, FakeDesktop())
        self.assertEqual((health["voiceSend"], health["voiceSendError"], "voiceTrial" in health), (False, "VOICE_CABLE_NOT_READY", False))

    def route_health(self, system="physical", account=ACCOUNT):
        with patch.object(worker, "VoiceCable", return_value=FakeCable(system=system)):
            health = worker.execute(self.root, {"operation": "health", "account": account}, FakeDesktop())
        return (health["voiceSend"], health.get("voiceTrial"), health.get("voiceRoute"), health.get("voiceSendError"))

    def write_route(self, **fields):
        record = {"version": 1, "executable": str(self.root / "client" / "Weixin.exe"), "account": ACCOUNT, "state": "verified",
                  "systemRoute": "physical", "at": 1794900000000, **fields}
        (self.root / "state" / "input").mkdir(parents=True, exist_ok=True)
        (self.root / "state" / "input" / "voice-route.json").write_text(json.dumps(record), encoding="utf-8")

    def test_a_physical_default_microphone_passes_the_cable_check_but_wechats_input_stays_unverified(self):
        self.enable_voice()
        # Nothing known about WeChat's input: a trial may record, replies may not.
        self.assertEqual(self.route_health(), (False, True, "unverified", "VOICE_ROUTE_UNVERIFIED"))
        # The earlier setup (system default = CABLE Output) is still ready without a trial.
        self.assertEqual(self.route_health(system="cable"), (True, True, "system", None))
        # A matched clip from this client and account proves the route.
        self.write_route()
        self.assertEqual(self.route_health(), (True, True, "verified", None))
        # ... but not for another client file, another account or a corrupt record.
        self.write_route(executable=str(self.root / "other" / "Weixin.exe"))
        self.assertEqual(self.route_health()[2], "unverified")
        self.write_route(account="wxid_other")
        self.assertEqual(self.route_health()[2], "unverified")
        (self.root / "state" / "input" / "voice-route.json").write_text("{", encoding="utf-8")
        self.assertEqual(self.route_health()[2], "unverified")
        # Proven while the system default was the cable, and the default has changed since.
        self.write_route(systemRoute="cable")
        self.assertEqual(self.route_health(), (False, True, "unverified", "VOICE_ROUTE_UNVERIFIED"))
        with patch.object(worker, "VoiceCable", return_value=FakeCable()):
            report = worker.execute(self.root, {"operation": "voice-diagnose"}, FakeDesktop())
        self.assertEqual(report["route"], {"state": "unverified", "systemRoute": "physical", "reason": "VOICE_ROUTE_SYSTEM_CHANGED"})
        # The last normal recording did not show up: not ready, with the reason kept.
        self.write_route(state="failed", reason="VOICE_RECEIPT_OTHER_VOICE")
        self.assertEqual(self.route_health(), (False, True, "failed", "VOICE_ROUTE_FAILED"))
        with patch.object(worker, "VoiceCable", return_value=FakeCable()):
            report = worker.execute(self.root, {"operation": "voice-diagnose"}, FakeDesktop())
        self.assertEqual(report["route"], {"state": "failed", "systemRoute": "physical", "reason": "VOICE_RECEIPT_OTHER_VOICE", "at": 1794900000000})
        # The recording itself does not depend on the system defaults.
        desktop, cable = RecordingDesktop(drafts=[None]), FakeCable()
        self.assertTrue(self.run_voice(desktop, cable)["submitted"])
        self.assertEqual((cable.opened, cable.closed), (1, 1))

    def test_instances_of_the_client_and_other_wechats_are_reported(self):
        class Crowded(FakeDesktop):
            def instances(inner, executable):
                return {"same": 2, "others": ["D:\\Weixin\\Weixin.exe"]}
        with patch.object(worker, "VoiceCable", return_value=FakeCable()):
            report = worker.execute(self.root, {"operation": "voice-diagnose"}, Crowded())
        self.assertEqual(report["client"]["instances"], {"same": 2, "others": ["D:\\Weixin\\Weixin.exe"]})
        class Unreadable(FakeDesktop):
            def instances(inner, executable):
                raise OSError("no access")
        with patch.object(worker, "VoiceCable", return_value=FakeCable()):
            report = worker.execute(self.root, {"operation": "voice-diagnose"}, Unreadable())
        self.assertNotIn("instances", report["client"])
        self.assertEqual(report["client"]["running"], True)

    def test_recording_checks_account_chat_draft_permission_and_foreground_before_the_key(self):
        self.enable_voice()
        desktop, cable = RecordingDesktop(drafts=[None]), FakeCable()
        result = self.run_voice(desktop, cable)
        self.assertEqual(result["submitted"], True)
        self.assertEqual(result["durationMs"], 1000)
        self.assertLessEqual(result["recordStartedAt"], result["recordEndedAt"])
        self.assertEqual(desktop.calls, ["session-start", "activate", ("open", "文件传输助手"), "draft", "foreground-ok", "foreground-ok",
                                         "key-down", "foreground-ok", "foreground-ok", "foreground-ok", "key-up", "session-end"])
        self.assertEqual((cable.opened, cable.closed, cable.played), (1, 1, 1))
        self.assertGreaterEqual(desktop.binds, 2)  # the client is identified again right before the key

        for prepare, code, retryable in (
                (lambda d, c: setattr(d, "drafts", ["写了一半"]), "INPUT_DRAFT_PRESENT", False),
                (lambda d, c: setattr(d, "active", True), "INPUT_USER_ACTIVE", True),
                (lambda d, c: setattr(d, "foreground", False), "INPUT_FOREGROUND_CHANGED", False),
                (lambda d, c: setattr(d, "change_pid", True), "INPUT_ACCOUNT_CHANGED", False),
                (lambda d, c: setattr(d, "modifier", True), "INPUT_MODIFIER_HELD", True),
                (lambda d, c: setattr(c, "ready", False), "VOICE_CABLE_NOT_READY", False)):
            desktop, cable = RecordingDesktop(drafts=[None]), FakeCable()
            prepare(desktop, cable)
            self.assertCode(code, lambda: self.run_voice(desktop, cable), retryable=retryable)
            self.assertNotIn("key-down", desktop.calls)
            self.assertEqual(cable.opened, cable.closed)
            self.assertEqual(desktop.calls.count("session-start"), desktop.calls.count("session-end"))
        self.config["wechat"]["whitelist"]["private"] = []
        self.save()
        desktop = RecordingDesktop(drafts=[None])
        self.assertCode("INPUT_TARGET_NOT_ALLOWED", lambda: self.run_voice(desktop, FakeCable()))
        self.assertEqual(desktop.calls, [])

    def test_anything_that_stops_a_recording_releases_key_audio_and_session_and_stays_attempted(self):
        self.enable_voice()
        def pause(d, c): self.config["input"]["paused"] = True; self.save()
        def disable(d, c): self.config["input"]["voiceSend"] = False; self.save()
        def revoke(d, c): self.config["wechat"]["whitelist"]["private"] = []; self.save()
        stopped = []
        cases = (
            ("the user switches window", lambda d, c: setattr(d, "foreground", False), "INPUT_FOREGROUND_CHANGED"),
            ("the user presses a key", lambda d, c: setattr(d, "mark", 9), "INPUT_USER_ACTIVE"),
            ("sending is paused", pause, "INPUT_VOICE_CANCELLED"),
            ("voice is switched off", disable, "INPUT_VOICE_CANCELLED"),
            ("the chat is removed", revoke, "INPUT_TARGET_NOT_ALLOWED"),
            ("the audio device disappears", lambda d, c: setattr(c, "ready", False), "VOICE_CABLE_NOT_READY"),
            ("the service is stopping", lambda d, c: stopped.append(True), "INPUT_VOICE_CANCELLED"),
            ("playback times out", lambda d, c: setattr(c, "fail", "VOICE_CABLE_PLAYBACK_TIMEOUT"), "VOICE_CABLE_PLAYBACK_TIMEOUT"),
        )
        for label, interrupt, code in cases:
            with self.subTest(label):
                self.tearDown()
                self.setUp()
                self.enable_voice()
                stopped.clear()
                desktop, cable = RecordingDesktop(drafts=[None]), FakeCable()
                desktop.while_recording = lambda d=desktop, c=cable: interrupt(d, c)
                with self.assertRaises(worker.InputError) as caught:
                    self.run_voice(desktop, cable, cancelled=lambda: bool(stopped))
                error = caught.exception
                self.assertEqual((error.code, error.attempted, error.retryable), (code, True, False))
                self.assertEqual(error.detail["phase"], "recording")
                self.assertLessEqual(error.detail["recordStartedAt"], error.detail["recordEndedAt"])
                self.assertEqual(worker.failure(error)["detail"], error.detail)
                self.assertEqual((desktop.calls.count("key-down"), desktop.calls.count("key-up")), (1, 1))
                self.assertEqual((cable.opened, cable.closed), (1, 1))
                self.assertEqual(desktop.calls[-1], "session-end")

    def test_a_configured_test_chat_accepts_a_trial_and_nothing_else(self):
        self.enable_voice()
        friend = {**self.VOICE, "target": "123", "wxid": "wxid_friend", "name": "柔石"}
        # Not listed: refused before anything happens, trial or not.
        for request in (friend, {**friend, "trial": True}):
            desktop = RecordingDesktop(drafts=[None])
            with patch.object(worker, "VoiceCable", return_value=FakeCable()):
                self.assertCode("INPUT_VOICE_FILEHELPER_ONLY", lambda: worker.execute(self.root, request, desktop))
            self.assertEqual(desktop.calls, [])
        self.config["input"]["voiceTestTargets"] = ["123"]
        self.save()
        # Listed: a trial records in that chat; anything that is not a trial is still refused.
        desktop = RecordingDesktop(drafts=[None])
        with patch.object(worker, "VoiceCable", return_value=FakeCable()), patch.object(worker, "VOICE_GUARD_SECONDS", 0), patch.object(worker.time, "sleep"):
            self.assertTrue(worker.execute(self.root, {**friend, "trial": True}, desktop)["submitted"])
        self.assertIn(("open", "柔石"), desktop.calls)
        self.assertEqual(desktop.calls.count("key-down"), 1)
        desktop = RecordingDesktop(drafts=[None])
        with patch.object(worker, "VoiceCable", return_value=FakeCable()):
            self.assertCode("INPUT_VOICE_FILEHELPER_ONLY", lambda: worker.execute(self.root, friend, desktop))
        # Group chats never qualify; the list itself is validated.
        with patch.object(worker, "VoiceCable", return_value=FakeCable()):
            self.assertCode("INPUT_VOICE_FILEHELPER_ONLY", lambda: worker.execute(self.root, {**friend, "trial": True, "kind": "group", "target": "456"}, RecordingDesktop(drafts=[None])))
        for bad in ("123", ["0"], ["12a"], [123], ["1"] * 6):
            self.config["input"]["voiceTestTargets"] = bad
            self.save()
            self.assertCode("INPUT_VOICE_TEST_TARGETS_INVALID", lambda: worker.execute(self.root, {**friend, "trial": True}, FakeDesktop()))
        # Taking the chat off the list while the key is down stops the recording.
        self.config["input"]["voiceTestTargets"] = ["123"]
        self.save()
        desktop, cable = RecordingDesktop(drafts=[None]), FakeCable()
        def unlist():
            self.config["input"]["voiceTestTargets"] = []
            self.save()
        desktop.while_recording = unlist
        with patch.object(worker, "VoiceCable", return_value=cable), patch.object(worker, "VOICE_GUARD_SECONDS", 0), patch.object(worker.time, "sleep"):
            with self.assertRaises(worker.InputError) as caught:
                worker.execute(self.root, {**friend, "trial": True}, desktop)
        self.assertEqual((caught.exception.code, caught.exception.attempted), ("INPUT_TARGET_NOT_ALLOWED", True))
        self.assertEqual((desktop.calls.count("key-up"), cable.closed), (1, 1))

    def test_a_reply_to_an_authorized_friend_asks_the_host_right_before_the_key(self):
        self.enable_voice()
        reply = {**self.VOICE, "target": "123", "wxid": "wxid_friend", "name": "柔石", "voicePurpose": "reply", "confirmRecording": True}
        def record(request, answers):
            desktop, cable, asked = RecordingDesktop(drafts=[None]), FakeCable(), []
            def confirm():
                asked.append(list(desktop.calls))
                return answers.pop(0)
            with patch.object(worker, "VoiceCable", return_value=cable), patch.object(worker, "VOICE_GUARD_SECONDS", 0), patch.object(worker.time, "sleep"):
                try:
                    result = worker.execute(self.root, request, desktop, confirm=confirm)
                except worker.InputError as error:
                    result = error
            return result, desktop, cable, asked
        # Allowed: the question comes after the chat is open and checked, before the key goes down.
        result, desktop, cable, asked = record(reply, [""])
        self.assertTrue(result["submitted"])
        self.assertEqual(len(asked), 1)
        self.assertIn(("open", "柔石"), asked[0])
        self.assertNotIn("key-down", asked[0])
        self.assertEqual(desktop.calls.count("key-down"), 1)
        # Revoked or another account by then: nothing is recorded and nothing counts as sent.
        for answer in ("INPUT_VOICE_NOT_AUTHORIZED", "INPUT_ACCOUNT_CHANGED", "not a code"):
            result, desktop, cable, _ = record(reply, [answer])
            self.assertIsInstance(result, worker.InputError)
            expected = "INPUT_VOICE_NOT_AUTHORIZED" if answer == "not a code" else answer
            self.assertEqual((result.code, result.attempted), (expected, False))
            self.assertNotIn("key-down", desktop.calls)
            self.assertEqual((cable.opened, cable.closed, desktop.calls[-1]), (1, 1, "session-end"))
        # A reply without the host's confirmation, or to a group, or with an unknown purpose: refused at once.
        for request in ({**reply, "confirmRecording": False}, {**reply, "voicePurpose": "send"}, {**reply, "kind": "group", "target": "456"}):
            result, desktop, _, asked = record(request, [""])
            self.assertIsInstance(result, worker.InputError)
            self.assertEqual(asked, [])
            self.assertEqual(desktop.calls, [])
        # Not whitelisted: refused before anything, whatever the host would say.
        self.config["wechat"]["whitelist"]["private"] = ["999"]
        self.save()
        result, desktop, _, asked = record(reply, [""])
        self.assertEqual((result.code, asked, desktop.calls), ("INPUT_TARGET_NOT_ALLOWED", [], []))

    def test_the_worker_process_asks_over_its_pipe_and_a_closed_pipe_cancels(self):
        self.enable_voice()
        reply = {**self.VOICE, "target": "123", "wxid": "wxid_friend", "name": "柔石", "voicePurpose": "reply", "confirmRecording": True}
        for answer, submitted in (({"allowed": True}, True), ({"allowed": False, "code": "INPUT_VOICE_NOT_AUTHORIZED"}, False)):
            desktop, cable = RecordingDesktop(drafts=[None]), FakeCable()
            def script(send, answer_line, answer=answer):
                send(reply)
                self.assertEqual(answer_line(), {"ask": "record"})
                send(answer)
                # The host keeps the pipe open until the worker is done; closing it would cancel.
                for _ in range(500):
                    if "session-end" in desktop.calls:
                        break
                    threading.Event().wait(0.01)
            with patch.object(worker, "VoiceCable", return_value=cable), patch.object(worker, "VOICE_GUARD_SECONDS", 0), \
                    patch.object(worker.time, "sleep"), patch.object(worker, "watch_parent", lambda *args: None):
                try:
                    result, _ = self.serve(desktop, script)
                except worker.InputError as error:
                    result = error
            if submitted:
                if isinstance(result, worker.InputError):
                    self.fail("refused: " + result.code)
                self.assertTrue(result["submitted"])
            else:
                self.assertEqual((result.code, result.attempted), ("INPUT_VOICE_NOT_AUTHORIZED", False))
                self.assertNotIn("key-down", desktop.calls)

    def test_a_record_key_that_stays_down_is_reported(self):
        self.enable_voice()
        desktop = RecordingDesktop(drafts=[None])
        desktop.key_stuck = True
        with self.assertRaises(worker.InputError) as caught:
            self.run_voice(desktop, FakeCable())
        self.assertEqual((caught.exception.code, caught.exception.attempted), ("INPUT_VOICE_KEY_STUCK", True))
        self.assertEqual(desktop.calls.count("key-up"), 3)

    @contextlib.contextmanager
    def desktop_lock_held(self):
        """Another sender process owns the desktop lock."""
        import ctypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
        kernel.CreateMutexW.restype = ctypes.c_void_p
        kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint]
        kernel.ReleaseMutex.argtypes = [ctypes.c_void_p]
        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        ready, release, got = threading.Event(), threading.Event(), []
        def hold():
            handle = kernel.CreateMutexW(None, False, DESKTOP_LOCK)
            got.append(kernel.WaitForSingleObject(handle, 5000) in (0, 128))
            ready.set()
            release.wait(20)
            kernel.ReleaseMutex(handle)
            kernel.CloseHandle(handle)
        thread = threading.Thread(target=hold)
        thread.start()
        ready.wait(10)
        try:
            self.assertEqual(got, [True])
            yield
        finally:
            release.set()
            thread.join()

    def test_voice_text_batches_and_the_audio_check_share_one_desktop_lock(self):
        self.enable_voice()
        with self.desktop_lock_held():
            for request in (dict(self.VOICE), self.segment("你好"), self.segment("你好", hold=False), {"operation": "voice-check"}):
                desktop = FakeDesktop()
                with patch.object(worker, "VoiceCable", return_value=FakeCable()), self.assertRaises(worker.InputError) as caught:
                    self.serve(desktop, lambda send, answer, request=request: send(request))
                self.assertEqual((caught.exception.code, caught.exception.retryable, caught.exception.attempted), ("INPUT_DESKTOP_BUSY", True, False))
                self.assertEqual(desktop.calls, [])
            # Reading the configuration does not wait for the lock.
            with patch.object(worker, "VoiceCable", return_value=FakeCable()):
                report, _ = self.serve(FakeDesktop(), lambda send, answer: send({"operation": "voice-diagnose"}))
            self.assertEqual(report["recordKey"], "right-alt")

    def test_the_audio_route_report_names_the_first_thing_to_fix(self):
        import wechat_voice_output as output
        play, record, mic = output.cable_name("CABLE Input"), output.cable_name("CABLE Output"), "麦克风 (Realtek(R) Audio)"
        self.assertEqual((len(play), len(record)), (31, 31))  # Windows cuts device names at 31 characters

        def report(outputs, inputs, **defaults):
            cable = output.VoiceCable.__new__(output.VoiceCable)
            cable.audio = FakeAudio(outputs, inputs, **defaults)
            return cable

        # The earlier setup: both system defaults are CABLE Output. Still accepted.
        legacy = report(["扬声器", play], [mic, record], default=1)
        self.assertEqual(legacy.describe(), {
            "playback": {"expected": play, "count": 1}, "capture": {"expected": record, "count": 1},
            "defaultCapture": {"name": record, "cable": True}, "defaultCommunications": {"name": record, "cable": True}, "problem": "",
            "systemRoute": "cable"})
        self.assertEqual(legacy.device(), 1)
        # The physical microphone stays the system default (and default communications device): the cable is still ready.
        for defaults in ({"default": 0}, {"default": 1, "communications": 0}, {"default": None}):
            physical = report(["扬声器", play], [mic, record], **defaults)
            described = physical.describe()
            self.assertEqual((described["problem"], described["systemRoute"]), ("", "physical"))
            self.assertEqual(physical.device(), 1)
        self.assertEqual(report([play], [mic, record], default=0).describe()["defaultCapture"], {"name": mic, "cable": False})
        for outputs, inputs, defaults, problem in (
                (["扬声器"], [mic], {}, "VOICE_CABLE_PLAYBACK_MISSING"),
                (["扬声器", play], [mic], {}, "VOICE_CABLE_CAPTURE_MISSING"),
                ([play, play], [record], {}, "VOICE_CABLE_PLAYBACK_DUPLICATE"),
                ([play], [record, record], {}, "VOICE_CABLE_CAPTURE_DUPLICATE")):
            cable = report(outputs, inputs, **defaults)
            described = cable.describe()
            self.assertEqual(described["problem"], problem)
            with self.assertRaises(output.VoiceOutputError):
                cable.device()  # the same route cannot be used for a recording
        # The self-check needs only the two endpoints, whatever the system defaults are.
        physical = report([play], [mic, record], default=0)
        physical.loopback = lambda pcm: bytes(4000) + pcm
        self.assertEqual(physical.self_check()["heard"], True)
        # The self-check tone and the level it is judged by.
        tone = output.tone()
        self.assertEqual(len(tone), int(output.SAMPLE_RATE * output.CHECK_TONE_SECONDS) * 2)
        self.assertAlmostEqual(output.loudest_level(tone), output.CHECK_TONE_AMPLITUDE / 2 ** 0.5 / 32768, places=2)
        self.assertEqual(output.loudest_level(bytes(16000)), 0)
        self.assertLess(output.loudest_level(bytes(16000)), output.CHECK_MIN_LEVEL)
        heard = report([play], [record])
        heard.loopback = lambda pcm: bytes(4000) + pcm + bytes(4000)
        self.assertEqual(heard.self_check()["heard"], True)
        heard.loopback = lambda pcm: bytes(len(pcm) + 8000)  # muted cable
        self.assertEqual(heard.self_check(), {"heard": False, "level": 0.0, "expectedLevel": 0.1726, "toneMs": 500})


if __name__ == "__main__":
    unittest.main()
