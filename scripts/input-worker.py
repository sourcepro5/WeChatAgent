#!/usr/bin/env python3
"""Foreground keyboard-simulation sender for WeChat 4.x (development build).

No OCR and no mouse: the chat is opened with Ctrl+F + the reader's unique
display name + Enter, the text is pasted from the clipboard and checked with
Ctrl+A/Ctrl+C before Enter. Delivery is decided by the adapter's database
receipt, never by this process.
"""
import argparse
import base64
import contextlib
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import sys
import threading
import time

# The embedded Windows runtime uses an isolated ._pth and omits the script directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from wechat_voice_output import BYTE_RATE, MAX_PCM_BYTES, VoiceCable, VoiceOutputError, system_route

BACKEND = "wechat-input"
INTEGRATION = "WeChatAgent-Input-1"
OPERATIONS = ("health", "text", "file", "open", "voice")
# Read-only voice tools: they work with any sender backend and never touch a chat.
VOICE_TOOLS = ("voice-diagnose", "voice-check")
VOICE_CLIENT_VERSION = "4.2.0.12"
VOICE_RECORD_KEY = "right-alt"
VOICE_GUARD_SECONDS = 0.5
MAX_REQUEST_BYTES = 4 * ((MAX_PCM_BYTES + 2) // 3) + 4096
# One held session: how many segments, how long in total, and how long it may
# wait for the next segment before giving the foreground back.
BATCH_SEGMENTS = 20
BATCH_SECONDS = 120
BATCH_WAIT_SECONDS = (0.5, 20.0)
MAIN_WINDOW_CLASS = re.compile(r"Qt\d+QWindowIcon|WeChatMainWndForPC|mmui::MainWindow")
MAIN_WINDOW_TITLES = ("微信", "Weixin", "WeChat")
HOOK_MODULE = re.compile(r"^wechatagent[-_].*\.dll$", re.IGNORECASE)
MEDIA_SUFFIXES = (".gif", ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".mp4", ".mov")


class InputError(Exception):
    def __init__(self, code, *, attempted=False, retryable=False, detail=None):
        super().__init__(code)
        self.code = code
        self.attempted = attempted
        self.retryable = retryable
        self.detail = detail


def read_config(root):
    return json.loads((root / "config" / "wechatagent.json").read_text(encoding="utf-8-sig"))


def input_settings(config, root):
    section = config.get("input") or {}
    executable = section.get("wechatExecutable")
    if executable is None or executable == "":
        executable = (config.get("hook") or {}).get("wechatExecutable")
    if not isinstance(executable, str) or not executable or re.search(r'[\r\n"\x00]', executable):
        raise InputError("INPUT_CLIENT_REQUIRED")
    path = Path(executable)
    if not path.is_absolute():
        path = root / path
    send_key = section.get("sendKey", "enter")
    if send_key not in ("enter", "ctrl-enter"):
        raise InputError("INPUT_SEND_KEY_INVALID")
    idle = section.get("idleMs", 2000)
    if not isinstance(idle, int) or isinstance(idle, bool) or not 0 <= idle <= 30000:
        raise InputError("INPUT_IDLE_INVALID")
    # Private chats that may receive a trial recording besides the file transfer helper (opt-in, for testing).
    targets = section.get("voiceTestTargets", [])
    if (not isinstance(targets, list) or len(targets) > 5
            or not all(isinstance(item, str) and re.fullmatch(r"[1-9][0-9]{0,15}", item) for item in targets)):
        raise InputError("INPUT_VOICE_TEST_TARGETS_INVALID")
    return {"executable": str(path.resolve()), "sendKey": send_key, "idleMs": idle, "voiceTestTargets": list(targets),
            "paused": section.get("paused", False) is True, "voiceSend": section.get("voiceSend") is True}


def account_names(files):
    result = set()
    for file in files:
        parts = str(file).replace("/", "\\").lower().split("\\")
        for index, part in enumerate(parts):
            if part == "db_storage" and index:
                result.add(parts[index - 1])
    return sorted(result)


def hook_modules(modules, client_directory):
    """WeChatAgent Hook code inside the client process, by module path."""
    client = os.path.normcase(os.path.normpath(client_directory))
    found = []
    for module in modules:
        name = os.path.basename(module)
        if HOOK_MODULE.match(name):
            found.append(name)
        elif name.lower() == "version.dll" and os.path.normcase(os.path.dirname(os.path.normpath(module))) == client:
            found.append(name)
    return sorted(set(found))


def main_window_candidates(candidates, is_visible, title_of):
    """One process may own hidden helper windows of the main class; prefer one visible main window.

    Several processes, or several visible windows that are not the titled main window, stay ambiguous."""
    if len({pid for _, pid, _ in candidates}) != 1:
        return candidates
    visible = [row for row in candidates if is_visible(row[0])]
    if len(visible) == 1:
        return visible
    titled = [row for row in (visible or candidates) if title_of(row[0]) in MAIN_WINDOW_TITLES]
    return titled if len(titled) == 1 else candidates


def normalize_text(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def ansi_copy(text):
    """The text as it reads after a round trip through the system ANSI code page."""
    codec = "mbcs" if sys.platform == "win32" else "gbk"
    return text.encode(codec, "replace").decode(codec, "replace")


def mismatch_kind(expected, got):
    """How the text read back from the input box differs from what was pasted.

    Only the kind is kept, never either text: "empty" (nothing arrived), "ansi" (characters
    outside the ANSI code page became "?", the paste used the legacy text format), "partial"
    (the start of the text only) or "other"."""
    if not got:
        return "empty"
    want, have = normalize_text(expected), normalize_text(got)
    lossy = normalize_text(ansi_copy(want))
    if lossy != want and have == lossy:
        return "ansi"
    if want.startswith(have):
        return "partial"
    return "other"


def clear_staged(backend):
    """Remove what this program pasted and confirm the input box is empty again.

    False when that cannot be confirmed, for example because the window lost focus:
    the text may still be in WeChat's input box and must not be left unmentioned."""
    try:
        backend.discard_input()
        return backend.draft() is None
    except Exception:
        return False


# A paste that reads back differently is cleared and pasted once more before giving up.
PASTE_ATTEMPTS = 2


def _md5(file):
    digest = hashlib.md5()
    for chunk in iter(lambda: file.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.hexdigest()


def validate_file(root, request):
    source = Path(request.get("path", ""))
    base = root / "state" / "files" / "outgoing"
    try:
        source.resolve().relative_to(base.resolve())
    except ValueError:
        raise InputError("INPUT_FILE_OUTSIDE_OUTBOX")
    if not source.is_file() or source.is_symlink() or source.stat().st_size != request.get("size"):
        raise InputError("INPUT_FILE_INVALID")
    for parent in source.parents:
        if parent == root:
            break
        if parent.is_symlink():
            raise InputError("INPUT_FILE_INVALID")
    if source.suffix.lower() in MEDIA_SUFFIXES:
        raise InputError("INPUT_MEDIA_UNSUPPORTED")
    with source.open("rb") as file:
        digest = hashlib.file_digest(file, "md5").hexdigest() if hasattr(hashlib, "file_digest") else _md5(file)
    if digest != request.get("md5"):
        raise InputError("INPUT_FILE_CHANGED")
    return source.resolve()


class ChatHold:
    """One foreground session that stays in a chat between consecutive text segments.

    The first segment enters the backend session (foreground and clipboard are
    saved once); close() leaves it (they are restored once)."""

    def __init__(self, backend):
        self.backend = backend
        self.stack = None
        self.chat = None
        self.pid = None
        self.mark = None

    @contextlib.contextmanager
    def segment(self):
        if self.stack is None:
            stack = contextlib.ExitStack()
            stack.enter_context(self.backend.session())
            self.stack = stack
        yield

    def keep(self, chat, pid):
        self.chat, self.pid, self.mark = chat, pid, self.backend.input_mark()

    def close(self):
        stack, self.stack, self.chat = self.stack, None, None
        if stack is not None:
            stack.close()


ROUTE_FILE = ("state", "input", "voice-route.json")


def same_path(first, second):
    return os.path.normcase(os.path.normpath(str(first))) == os.path.normcase(os.path.normpath(str(second)))


def voice_route(root, executable, account, audio):
    """Whether WeChat is known to record from CABLE Output.

    Windows offers no reliable way to read which microphone a program uses, so this is
    decided by evidence: "system" when both system default microphones are CABLE Output
    (the earlier setup); "verified" when a clip sent from this client and account was found
    in the chat with matching audio; "failed" when the last normal recording produced no
    matching message; otherwise "unverified"."""
    current = system_route(audio)
    if current == "cable":
        return {"state": "system", "systemRoute": current}
    try:
        record = json.loads(root.joinpath(*ROUTE_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        record = None
    if (not isinstance(record, dict) or record.get("version") != 1 or not isinstance(record.get("executable"), str)
            or not same_path(record["executable"], executable) or str(record.get("account", "")).lower() != str(account).lower()):
        return {"state": "unverified", "systemRoute": current}
    at = record.get("at") if isinstance(record.get("at"), int) else None
    if record.get("state") == "verified":
        # Proven while the system default was the cable: a WeChat left on "Default" may now record the physical microphone.
        if record.get("systemRoute") == "cable":
            return {"state": "unverified", "systemRoute": current, "reason": "VOICE_ROUTE_SYSTEM_CHANGED"}
        return {"state": "verified", "systemRoute": current, **({"at": at} if at else {})}
    if record.get("state") == "failed":
        reason = record.get("reason") if re.fullmatch(r"VOICE_[A-Z_]{3,60}", str(record.get("reason", ""))) else "VOICE_RECEIPT_NOT_FOUND"
        return {"state": "failed", "systemRoute": current, "reason": reason, **({"at": at} if at else {})}
    return {"state": "unverified", "systemRoute": current}


def voice_report(root, config, backend):
    """What foreground voice needs, item by item. Read-only: no keystroke and no sound."""
    report = {"backend": config["runtime"]["sender"], "recordKey": VOICE_RECORD_KEY, "requiredVersion": VOICE_CLIENT_VERSION,
              "target": "filehelper"}
    client = {}
    try:
        settings = input_settings(config, root)
        report["enabled"], report["paused"] = settings["voiceSend"], settings["paused"]
        executable = settings["executable"]
        if os.path.exists(os.path.join(os.path.dirname(executable), "version.dll")):
            raise InputError("INPUT_CLIENT_HAS_PROXY_DLL")
        with contextlib.suppress(Exception):
            client["version"] = backend.file_version(executable)
        client["executable"] = executable
        with contextlib.suppress(Exception):
            # Windows keeps per-app sound settings per program file: every running copy of this
            # file shares one setting, other copies of WeChat have their own.
            client["instances"] = backend.instances(executable)
        identity = backend.bind(executable)
        client.update(version=identity["version"], accounts=identity["databaseAccounts"], visible=identity["visible"],
                      hookLoaded=bool(identity["hookModules"]), running=True)
    except InputError as error:
        client["error"] = error.code
    report["client"] = client
    try:
        report["audio"] = VoiceCable().describe()
    except Exception:
        report["audio"] = {"problem": "VOICE_AUDIO_API_UNAVAILABLE"}
    if "systemRoute" in report["audio"] and client.get("executable") and len(client.get("accounts") or []) == 1:
        report["route"] = voice_route(root, client["executable"], client["accounts"][0], report["audio"])
    elif "systemRoute" in report["audio"]:
        report["route"] = {"state": "unverified", "systemRoute": report["audio"]["systemRoute"]}
    return report


def voice_tool(root, config, operation, backend):
    if operation == "voice-diagnose":
        return voice_report(root, config, backend)
    # The audio check plays a tone into the virtual cable and listens on its other end.
    # WeChat is not involved and nothing is sent.
    try:
        return {"audio": VoiceCable().self_check()}
    except VoiceOutputError as error:
        raise InputError(str(error)) from None


def execute(root, request, backend, cancelled=lambda: False, hold=None, confirm=lambda: ""):
    config = read_config(root)
    operation = request.get("operation")
    if operation in VOICE_TOOLS:
        return voice_tool(root, config, operation, backend)
    if config["runtime"]["sender"] != BACKEND:
        raise InputError("INPUT_BACKEND_CHANGED")
    if operation not in OPERATIONS:
        raise InputError("INPUT_OPERATION_UNSUPPORTED")
    settings = input_settings(config, root)
    executable = settings["executable"]
    if os.path.exists(os.path.join(os.path.dirname(executable), "version.dll")):
        raise InputError("INPUT_CLIENT_HAS_PROXY_DLL")
    expected = str(request.get("account", "")).lower()
    identity = backend.bind(executable)
    if identity["hookModules"]:
        raise InputError("INPUT_CLIENT_HAS_HOOK")
    if not expected or identity["databaseAccounts"] != [expected]:
        raise InputError("INPUT_ACCOUNT_MISMATCH")
    if operation == "health":
        health = {
            "pid": identity["pid"], "version": identity["version"], "databaseAccounts": identity["databaseAccounts"],
            "backend": BACKEND, "integration": INTEGRATION, "ready": identity["visible"], "hookLoaded": False,
            "ocr": False, "mouse": False, "textSend": True, "fileSend": True, "stickerSend": False,
            "paused": settings["paused"], "sendKey": settings["sendKey"],
        }
        if settings["voiceSend"] and identity["version"] == VOICE_CLIENT_VERSION:
            try:
                cable = VoiceCable()
                cable.device()
                route = voice_route(root, executable, expected, cable.describe())
                health["voiceRoute"] = route["state"]
                # The cable is there. A trial may record now; replies wait until WeChat's input is proven.
                health["voiceTrial"] = True
                health["voiceSend"] = route["state"] in ("system", "verified")
                if not health["voiceSend"]:
                    health["voiceSendError"] = "VOICE_ROUTE_FAILED" if route["state"] == "failed" else "VOICE_ROUTE_UNVERIFIED"
            except VoiceOutputError as error:
                health["voiceSend"] = False
                health["voiceSendError"] = str(error)
        elif settings["voiceSend"]:
            health["voiceSend"] = False
            health["voiceSendError"] = "INPUT_VOICE_VERSION_UNSUPPORTED"
        return health
    if settings["paused"]:
        raise InputError("INPUT_PAUSED", retryable=True)
    if not identity["visible"]:
        raise InputError("INPUT_WINDOW_NOT_VISIBLE")
    kind, target = request.get("kind"), request.get("target")
    key = "groups" if kind == "group" else "private"
    if kind not in ("group", "private") or str(target) not in map(str, config["wechat"]["whitelist"][key]):
        raise InputError("INPUT_TARGET_NOT_ALLOWED")
    name = request.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > 200 or re.search(r"[\r\n\x00]", name):
        raise InputError("INPUT_TARGET_INVALID")
    if operation == "voice":
        return send_voice(root, request, backend, settings, identity, expected, cancelled, confirm)
    if operation == "open":
        # Manual dry run (CLI only): open the chat exactly like a send, then stop.
        if backend.user_active(settings["idleMs"]):
            raise InputError("INPUT_USER_ACTIVE", retryable=True)
        with backend.session():
            backend.activate()
            backend.open_chat(name)
            existing = backend.draft()
            if existing == name:
                backend.cancel_search()
                raise InputError("INPUT_TARGET_NOT_FOUND")
        return {"opened": True, "draftPresent": existing is not None, "submitted": False}
    text = request.get("text")
    if operation == "text" and (not isinstance(text, str) or not text.strip() or len(text.encode("utf-8")) > 16000):
        raise InputError("INPUT_TEXT_INVALID")
    source = validate_file(root, request) if operation == "file" else None
    chat = (expected, kind, str(target), name)
    # Still inside the chat a previous segment of this batch opened: no new
    # activation and no new search. Any other chat is opened from scratch.
    resumed = hold is not None and operation == "text" and hold.chat == chat and hold.pid == identity["pid"]
    if not resumed and backend.user_active(settings["idleMs"]):
        raise InputError("INPUT_USER_ACTIVE", retryable=True)

    attempted = False
    staged = False
    with (hold.segment() if hold is not None else backend.session()):
        try:
            if resumed:
                backend.assert_foreground()
                # Any key or mouse input since our last keystroke: the user has
                # taken over, so nothing more is typed and focus stays with them.
                if backend.input_mark() != hold.mark:
                    backend.yield_to_user()
                    raise InputError("INPUT_USER_ACTIVE", retryable=True)
            else:
                backend.activate()
                backend.open_chat(name)
            existing = backend.draft()
            if existing is not None:
                if not resumed and existing == name:
                    # Enter opened nothing: focus is still in the search box holding the name.
                    backend.cancel_search()
                    raise InputError("INPUT_TARGET_NOT_FOUND")
                if resumed:
                    backend.yield_to_user()
                raise InputError("INPUT_DRAFT_PRESENT")
            staged = True
            if operation == "text":
                kinds = []
                for _ in range(PASTE_ATTEMPTS):
                    staged = True
                    backend.paste_text(text)
                    pasted = backend.draft()
                    if pasted is not None and normalize_text(pasted) == normalize_text(text):
                        break
                    kinds.append(mismatch_kind(text, pasted))
                    if not clear_staged(backend):
                        raise InputError("INPUT_DISCARD_FAILED", detail={"after": "INPUT_CONTENT_MISMATCH", "mismatch": kinds})
                    staged = False
                else:
                    # Nothing was submitted and the input box is empty again: a later attempt
                    # may succeed (a fresh activation, search and paste).
                    raise InputError("INPUT_CONTENT_MISMATCH", retryable=True,
                                     detail={"mismatch": kinds, "expectedLength": len(normalize_text(text))})
            else:
                backend.paste_file(str(source))
                if not backend.file_staged(str(source)):
                    raise InputError("INPUT_CONTENT_MISMATCH")
            # Re-read permission and pause settings after navigation/paste.
            latest = read_config(root)
            latest_settings = input_settings(latest, root)
            if latest["runtime"]["sender"] != BACKEND or latest_settings["paused"]:
                raise InputError("INPUT_PAUSED", retryable=True)
            if str(target) not in map(str, latest["wechat"]["whitelist"][key]):
                raise InputError("INPUT_TARGET_NOT_ALLOWED")
            current = backend.bind(executable)
            if current["pid"] != identity["pid"] or current["databaseAccounts"] != [expected] or current["hookModules"]:
                raise InputError("INPUT_ACCOUNT_CHANGED")
            backend.assert_foreground()
            attempted = True
            backend.submit(latest_settings["sendKey"])
            if not backend.input_cleared():
                raise InputError("INPUT_SUBMIT_UNCONFIRMED", attempted=True)
            if hold is not None:
                hold.keep(chat, identity["pid"])
        except InputError as error:
            error.attempted = error.attempted or attempted
            if staged and not error.attempted and not clear_staged(backend):
                raise InputError("INPUT_DISCARD_FAILED", detail={"after": error.code}) from None
            raise
        except Exception:
            if staged and not attempted and not clear_staged(backend):
                raise InputError("INPUT_DISCARD_FAILED", detail={"after": "INPUT_OPERATION_FAILED"}) from None
            raise InputError("INPUT_OPERATION_FAILED", attempted=attempted)
    return {"ret": 0, "submitted": True, "receiptRequired": True}


def failure(error):
    if isinstance(error, InputError):
        return {"ok": False, "code": error.code, "attempted": error.attempted, "retryable": error.retryable,
                **({"detail": error.detail} if error.detail else {})}
    return {"ok": False, "code": "INPUT_OPERATION_FAILED", "attempted": False}


def text_batch(root, first, backend, receive, respond, clock=time.monotonic):
    """Consecutive text segments of one reply: one activation, one search, one restore.

    Every segment is re-checked, pasted, verified and submitted exactly like a
    single send and gets its own result line. The batch ends, and the foreground
    and clipboard are restored once, when a segment is not marked "hold", when a
    segment fails for any reason, or when no next segment arrives in time.
    receive(seconds) returns the next request, or None to end the batch."""
    hold = ChatHold(backend)
    request, sent, limit, wait_until = first, 0, clock() + BATCH_SECONDS, 0
    try:
        while request is not None:
            if request.get("operation") == "health":
                # Answered from inside the session; never touches the desktop.
                try:
                    respond({"ok": True, "data": execute(root, request, backend)})
                except Exception as error:
                    respond(failure(error))
            else:
                try:
                    data = execute(root, request, backend, hold=hold)
                except Exception as error:
                    hold.close()
                    respond(failure(error))
                    return
                sent += 1
                if request.get("hold") is not True or sent >= BATCH_SEGMENTS or clock() >= limit:
                    hold.close()
                    respond({"ok": True, "data": data})
                    return
                respond({"ok": True, "data": data})
                wait = request.get("holdMs")
                wait = wait / 1000 if isinstance(wait, int) and not isinstance(wait, bool) else BATCH_WAIT_SECONDS[0]
                wait_until = clock() + min(max(wait, BATCH_WAIT_SECONDS[0]), BATCH_WAIT_SECONDS[1])
            request = receive(max(0.0, min(wait_until, limit) - clock()))
    finally:
        hold.close()


def voice_target(request, settings):
    """'' when this process may record into the chat; the host decides plugin authorization."""
    if request.get("wxid") == "filehelper" and request["name"] in ("文件传输助手", "File Transfer"):
        return ""
    if request["kind"] != "private" or request.get("wxid") in (None, "filehelper"):
        return "INPUT_VOICE_FILEHELPER_ONLY"
    purpose = request.get("voicePurpose", "trial" if request.get("trial") is True else None)
    if purpose == "trial":
        # A configured test chat accepts only a trial, never a reply.
        return "" if str(request["target"]) in settings["voiceTestTargets"] else "INPUT_VOICE_FILEHELPER_ONLY"
    if purpose == "reply":
        # A model reply to a chat the speech-recognition plugin is authorized for. The host checks the
        # grant when queuing and answers again right before the record key (confirm below).
        return "" if request.get("confirmRecording") is True else "INPUT_VOICE_NOT_AUTHORIZED"
    return "INPUT_VOICE_FILEHELPER_ONLY"


def send_voice(root, request, backend, settings, identity, account, cancelled, confirm=lambda: ""):
    if not settings["voiceSend"] or identity["version"] != VOICE_CLIENT_VERSION:
        raise InputError("INPUT_VOICE_UNSUPPORTED")
    problem = voice_target(request, settings)
    if problem:
        raise InputError(problem)
    try:
        pcm = base64.b64decode(request.get("pcmBase64", ""), validate=True)
    except (ValueError, TypeError):
        raise InputError("INPUT_VOICE_INVALID_PCM") from None
    if not 0 < len(pcm) <= MAX_PCM_BYTES or len(pcm) % 2:
        raise InputError("INPUT_VOICE_INVALID_PCM")
    if backend.user_active(settings["idleMs"]):
        raise InputError("INPUT_USER_ACTIVE", retryable=True)

    def still_permitted():
        latest = read_config(root)
        current_settings = input_settings(latest, root)
        if (latest["runtime"]["sender"] != BACKEND or current_settings["paused"] or not current_settings["voiceSend"]
                or current_settings["executable"] != settings["executable"]):
            raise InputError("INPUT_VOICE_CANCELLED")
        if str(request["target"]) not in map(str, latest["wechat"]["whitelist"]["private"]):
            raise InputError("INPUT_TARGET_NOT_ALLOWED")
        if voice_target(request, current_settings):
            raise InputError("INPUT_TARGET_NOT_ALLOWED")

    checked = [time.monotonic()]

    def guard():
        """Runs many times a second while the record key is down."""
        if cancelled():
            raise InputError("INPUT_VOICE_CANCELLED")
        backend.assert_foreground()
        if time.monotonic() - checked[0] >= VOICE_GUARD_SECONDS:
            # Pausing, disabling, removing the chat or unplugging the audio route stops the recording.
            checked[0] = time.monotonic()
            still_permitted()
            cable.device()

    timing = {}
    try:
        cable = VoiceCable()
        with backend.session(), cable.prepare(pcm) as play:
            if cancelled():
                raise InputError("INPUT_VOICE_CANCELLED")
            backend.activate()
            backend.open_chat(request["name"])
            existing = backend.draft()
            if existing is not None:
                if existing == request["name"]:
                    backend.cancel_search()
                    raise InputError("INPUT_TARGET_NOT_FOUND")
                raise InputError("INPUT_DRAFT_PRESENT")
            still_permitted()
            current = backend.bind(settings["executable"])
            if current["pid"] != identity["pid"] or current["databaseAccounts"] != [account] or current["hookModules"]:
                raise InputError("INPUT_ACCOUNT_CHANGED")
            cable.device()
            guard()
            if request.get("confirmRecording") is True:
                # The host checks the plugin grant and the reader account one last time.
                answer = confirm()
                if answer:
                    raise InputError(answer if re.fullmatch(r"[A-Z][A-Z0-9_]{2,79}", answer) else "INPUT_VOICE_NOT_AUTHORIZED")
                guard()
            # From here the record key goes down. Whatever stops the recording after that
            # is reported as attempted: releasing the key may already have sent a clip.
            result = backend.record_voice(play, len(pcm) / BYTE_RATE, guard)
            timing = result if isinstance(result, dict) else {}
    except VoiceOutputError as error:
        raise InputError(str(error)) from None
    return {"ret": 0, "submitted": True, "receiptRequired": True, "durationMs": len(pcm) * 1000 // BYTE_RATE,
            **{name: timing[name] for name in ("recordStartedAt", "recordEndedAt") if name in timing}}


def watch_parent(pid, on_exit=None):
    # Windows service shutdown can terminate Node without delivering SIGTERM.
    # Keep a handle to that exact process so an orphan cannot continue sending.
    if not isinstance(pid, int) or pid <= 0:
        raise InputError("INPUT_PARENT_INVALID")
    import ctypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = [ctypes.c_uint, ctypes.c_bool, ctypes.c_uint]
    kernel.OpenProcess.restype = ctypes.c_void_p
    kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint]
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    handle = kernel.OpenProcess(0x00100000, False, pid)
    if not handle:
        raise InputError("INPUT_PARENT_NOT_RUNNING")
    if kernel.WaitForSingleObject(handle, 0) != 258:
        kernel.CloseHandle(handle)
        raise InputError("INPUT_PARENT_NOT_RUNNING")
    def monitor():
        kernel.WaitForSingleObject(handle, 0xFFFFFFFF)
        kernel.CloseHandle(handle)
        if on_exit is None:
            os._exit(6)
        on_exit()
    threading.Thread(target=monitor, daemon=True).start()


class WindowsInput:
    """Win32 desktop operations: SendInput keystrokes and the clipboard only."""

    VK = {"ctrl": 0x11, "alt": 0x12, "right_alt": 0xA5, "enter": 0x0D, "escape": 0x1B, "delete": 0x2E, "end": 0x23,
          "a": 0x41, "c": 0x43, "f": 0x46, "v": 0x56}
    EXTENDED = {"delete", "end", "right_alt"}

    def __init__(self):
        try:
            import ctypes
            from ctypes import wintypes
            import psutil
            import win32api
            import win32clipboard
            import win32con
            import win32gui
            import win32process
        except ImportError:
            raise InputError("INPUT_DEPENDENCIES_MISSING")
        self.ctypes, self.wintypes, self.psutil = ctypes, wintypes, psutil
        self.api, self.clip, self.con, self.gui, self.process = win32api, win32clipboard, win32con, win32gui, win32process
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        u = self.user32
        u.GetForegroundWindow.restype = ctypes.c_void_p
        for fn in (u.SetForegroundWindow, u.BringWindowToTop, u.IsWindow):
            fn.argtypes = [ctypes.c_void_p]
        u.GetWindowThreadProcessId.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        u.GetWindowThreadProcessId.restype = wintypes.DWORD
        u.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
        u.GetClipboardSequenceNumber.restype = wintypes.DWORD
        self.hwnd = None
        self.pid = None
        self.sentinel = None
        self.owned_sequence = None
        self.user_owns_focus = False
        self._define_input()

    # --- process and window -------------------------------------------------
    def file_version(self, executable):
        version = self.api.GetFileVersionInfo(executable, "\\")
        ms, ls = version["FileVersionMS"], version["FileVersionLS"]
        return f"{ms >> 16}.{ms & 65535}.{ls >> 16}.{ls & 65535}"

    def modules(self, pid):
        handle = self.api.OpenProcess(0x0400 | 0x0010, False, pid)
        try:
            return [self.process.GetModuleFileNameEx(handle, module) for module in self.process.EnumProcessModulesEx(handle, 0x03)]
        finally:
            self.api.CloseHandle(handle)

    def locate(self, executable):
        candidates, matching = [], set()
        def inspect(hwnd, _):
            try:
                if not MAIN_WINDOW_CLASS.fullmatch(self.gui.GetClassName(hwnd)):
                    return
                _, pid = self.process.GetWindowThreadProcessId(hwnd)
                process = self.psutil.Process(pid)
                if os.path.normcase(process.exe()) != os.path.normcase(executable):
                    return
                matching.add(pid)
                accounts = account_names(file.path for file in process.open_files())
                if accounts:
                    candidates.append((hwnd, pid, accounts))
            except (self.psutil.Error, OSError):
                return
        self.gui.EnumWindows(inspect, None)
        if not candidates:
            raise InputError("INPUT_ACCOUNT_UNVERIFIED" if matching else "INPUT_WECHAT_NOT_RUNNING")
        rows = main_window_candidates(candidates, self.gui.IsWindowVisible, self.gui.GetWindowText)
        if len(rows) != 1:
            raise InputError("INPUT_WINDOW_OR_ACCOUNT_AMBIGUOUS")
        return rows[0]

    def instances(self, executable):
        """Running WeChat main windows: how many belong to this program file, and which other files."""
        same, others = set(), set()
        def inspect(hwnd, _):
            try:
                if not MAIN_WINDOW_CLASS.fullmatch(self.gui.GetClassName(hwnd)) or not self.gui.IsWindowVisible(hwnd):
                    return
                _, pid = self.process.GetWindowThreadProcessId(hwnd)
                exe = self.psutil.Process(pid).exe()
                if os.path.basename(exe).lower() not in ("weixin.exe", "wechat.exe"):
                    return
                if same_path(exe, executable):
                    same.add(pid)
                else:
                    others.add(exe)
            except (self.psutil.Error, OSError):
                return
        self.gui.EnumWindows(inspect, None)
        return {"same": len(same), "others": sorted(others)[:5]}

    def bind(self, executable):
        hwnd, pid, accounts = self.locate(executable)
        if self.hwnd is not None and hwnd != self.hwnd:
            raise InputError("INPUT_WINDOW_CHANGED")
        self.hwnd, self.pid = hwnd, pid
        try:
            hooks = hook_modules(self.modules(pid), os.path.dirname(executable))
        except Exception:
            raise InputError("INPUT_CLIENT_UNVERIFIED")
        return {"pid": pid, "version": self.file_version(executable), "databaseAccounts": accounts,
                "hookModules": hooks, "visible": bool(self.gui.IsWindowVisible(hwnd))}

    def user_active(self, idle_ms):
        info = self._last_input()
        return idle_ms > 0 and (self.api.GetTickCount() - info) & 0xFFFFFFFF < idle_ms

    def input_mark(self):
        """Tick of the last key or mouse input, ours or the user's."""
        return self._last_input()

    def yield_to_user(self):
        """The user is working in this window: leave the foreground where it is."""
        self.user_owns_focus = True

    def _last_input(self):
        class LASTINPUTINFO(self.ctypes.Structure):
            _fields_ = [("cbSize", self.wintypes.UINT), ("dwTime", self.wintypes.DWORD)]
        info = LASTINPUTINFO(self.ctypes.sizeof(LASTINPUTINFO), 0)
        if not self.user32.GetLastInputInfo(self.ctypes.byref(info)):
            raise InputError("INPUT_IDLE_UNAVAILABLE")
        return info.dwTime

    # --- foreground ----------------------------------------------------------
    def assert_foreground(self):
        if self.user32.GetForegroundWindow() != self.hwnd:
            raise InputError("INPUT_FOREGROUND_CHANGED")

    def _bring(self, hwnd):
        current = self.user32.GetForegroundWindow()
        this_thread = self.api.GetCurrentThreadId()
        target_thread = self.user32.GetWindowThreadProcessId(hwnd, None)
        foreground_thread = self.user32.GetWindowThreadProcessId(current, None) if current else 0
        attached = []
        for thread in {target_thread, foreground_thread} - {0, this_thread}:
            if self.user32.AttachThreadInput(this_thread, thread, True):
                attached.append(thread)
        try:
            self.user32.BringWindowToTop(hwnd)
            self.user32.SetForegroundWindow(hwnd)
        finally:
            for thread in attached:
                self.user32.AttachThreadInput(this_thread, thread, False)

    def activate(self):
        if self.gui.IsIconic(self.hwnd):
            self.gui.ShowWindow(self.hwnd, self.con.SW_RESTORE)
            time.sleep(0.3)
        for attempt in range(3):
            self._bring(self.hwnd)
            time.sleep(0.25)
            if self.user32.GetForegroundWindow() == self.hwnd:
                return
            if attempt == 0:
                # A lone Alt tap lets a background process take the foreground.
                self._keys([("alt", True), ("alt", False)])
        raise InputError("INPUT_FOREGROUND_DENIED")

    # --- keyboard ------------------------------------------------------------
    def _define_input(self):
        ctypes, wintypes = self.ctypes, self.wintypes
        ulong_ptr = ctypes.c_size_t
        class KEYBDINPUT(ctypes.Structure):
            _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                        ("time", wintypes.DWORD), ("dwExtraInfo", ulong_ptr)]
        class MOUSEINPUT(ctypes.Structure):
            _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
                        ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ulong_ptr)]
        class UNION(ctypes.Union):
            _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT)]
        class INPUT(ctypes.Structure):
            _fields_ = [("type", wintypes.DWORD), ("u", UNION)]
        self.KEYBDINPUT, self.INPUT = KEYBDINPUT, INPUT
        self.user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]

    def _keys(self, steps):
        items = (self.INPUT * len(steps))()
        for index, (key, down) in enumerate(steps):
            items[index].type = 1
            flags = (0 if down else 0x0002) | (0x0001 if key in self.EXTENDED else 0)
            items[index].u.ki = self.KEYBDINPUT(self.VK[key], 0, flags, 0, 0)
        if self.user32.SendInput(len(steps), items, self.ctypes.sizeof(self.INPUT)) != len(steps):
            raise InputError("INPUT_KEYS_BLOCKED")

    def _combo(self, *keys):
        self.assert_foreground()
        self._keys([(key, True) for key in keys] + [(key, False) for key in reversed(keys)])

    # --- clipboard -----------------------------------------------------------
    def _open(self):
        for _ in range(20):
            try:
                self.clip.OpenClipboard()
                return
            except Exception:
                time.sleep(0.05)
        raise InputError("INPUT_CLIPBOARD_BUSY", retryable=True)

    def _set(self, items, tolerant=False):
        self._open()
        try:
            self.clip.EmptyClipboard()
            for fmt, data in items:
                if tolerant:
                    with contextlib.suppress(Exception):
                        self.clip.SetClipboardData(fmt, data)
                else:
                    self.clip.SetClipboardData(fmt, data)
        finally:
            self.clip.CloseClipboard()
        self.owned_sequence = self.user32.GetClipboardSequenceNumber()

    def _read_text(self):
        self._open()
        try:
            if self.clip.IsClipboardFormatAvailable(self.con.CF_UNICODETEXT):
                return self.clip.GetClipboardData(self.con.CF_UNICODETEXT)
            return None
        finally:
            self.clip.CloseClipboard()

    def _read_files(self):
        self._open()
        try:
            if self.clip.IsClipboardFormatAvailable(self.con.CF_HDROP):
                return list(self.clip.GetClipboardData(self.con.CF_HDROP))
            return None
        finally:
            self.clip.CloseClipboard()

    def _snapshot(self):
        """Copy the user's clipboard formats that can be restored as plain bytes/text."""
        saved = []
        skip = {2, 3, 9, 14}  # bitmap/metafile/palette handles
        self._open()
        try:
            fmt = self.clip.EnumClipboardFormats(0)
            while fmt:
                if fmt not in skip:
                    with contextlib.suppress(Exception):
                        data = self.clip.GetClipboardData(fmt)
                        if fmt == self.con.CF_HDROP:
                            data = self._dropfiles(list(data))
                        if isinstance(data, (bytes, str)):
                            saved.append((fmt, data))
                fmt = self.clip.EnumClipboardFormats(fmt)
        finally:
            self.clip.CloseClipboard()
        return saved

    @staticmethod
    def _dropfiles(paths):
        import struct
        header = struct.pack("<IiiII", 20, 0, 0, 0, 1)
        return header + ("\0".join(paths) + "\0\0").encode("utf-16-le")

    def _copy_selection(self):
        """Ctrl+A, Ctrl+C in the focused field; the sentinel survives when it is empty."""
        self.sentinel = "WeChatAgent-input-" + os.urandom(8).hex()
        self._set([(self.con.CF_UNICODETEXT, self.sentinel)])
        self._combo("ctrl", "a")
        time.sleep(0.12)
        self._combo("ctrl", "c")
        time.sleep(0.25)
        # Our own copy changed the clipboard; it still counts as ours for the restore.
        self.owned_sequence = self.user32.GetClipboardSequenceNumber()

    # --- chat operations ----------------------------------------------------
    @contextlib.contextmanager
    def session(self):
        previous = self.user32.GetForegroundWindow()
        saved = self._snapshot()
        try:
            yield
        finally:
            with contextlib.suppress(Exception):
                if self.owned_sequence is not None and self.user32.GetClipboardSequenceNumber() == self.owned_sequence:
                    if saved:
                        self._set(saved, tolerant=True)
                    else:
                        self._open()
                        try:
                            self.clip.EmptyClipboard()
                        finally:
                            self.clip.CloseClipboard()
            with contextlib.suppress(Exception):
                if (not self.user_owns_focus and previous and previous != self.hwnd and self.user32.IsWindow(previous)
                        and self.user32.GetForegroundWindow() == self.hwnd):
                    self._bring(previous)

    def open_chat(self, name):
        self.assert_foreground()
        self._combo("ctrl", "f")
        time.sleep(0.5)
        self._combo("ctrl", "a")
        time.sleep(0.1)
        self._set([(self.con.CF_UNICODETEXT, name)])
        self._combo("ctrl", "v")
        time.sleep(0.7)
        self._combo("enter")
        time.sleep(0.9)

    def cancel_search(self):
        if self.user32.GetForegroundWindow() == self.hwnd:
            self._combo("escape")
            time.sleep(0.2)

    def draft(self):
        """Text of the focused input, or None when it is empty."""
        self._copy_selection()
        text = self._read_text()
        if text == self.sentinel:
            return None
        return text if text is not None else ""

    def paste_text(self, text):
        self._set([(self.con.CF_UNICODETEXT, text)])
        self._combo("ctrl", "v")
        time.sleep(min(len(text) * 0.002, 1.0) + 0.3)

    def paste_file(self, path):
        effect = self.clip.RegisterClipboardFormat("Preferred DropEffect")
        self._set([(self.con.CF_HDROP, self._dropfiles([path])), (effect, (1).to_bytes(4, "little"))])
        self._combo("ctrl", "v")
        time.sleep(1.2)

    def file_staged(self, path):
        self._copy_selection()
        files = self._read_files()
        if files is not None:
            return [os.path.normcase(item) for item in files] == [os.path.normcase(path)]
        return self._read_text() not in (None, self.sentinel)

    def submit(self, send_key):
        self._combo("ctrl", "end")
        time.sleep(0.08)
        if send_key == "ctrl-enter":
            self._combo("ctrl", "enter")
        else:
            self._combo("enter")
        time.sleep(0.5)

    def record_voice(self, play, duration, guard):
        """Hold the record key while the clip plays; returns when the key went down and up (epoch ms)."""
        if any(self.user32.GetAsyncKeyState(key) & 0x8000 for key in (0x10, 0x11, 0x12)):
            raise InputError("INPUT_MODIFIER_HELD", retryable=True)
        guard()
        now = lambda: int(time.time() * 1000)
        started = now()
        self._keys([("right_alt", True)])
        try:
            time.sleep(0.05)
            input_tick = self._last_input()
            def recording_guard():
                guard()
                if self._last_input() != input_tick:
                    raise InputError("INPUT_USER_ACTIVE")
            time.sleep(0.30)
            recording_guard()
            play(recording_guard)
            time.sleep(max(0.35, 0.8 - duration))
            recording_guard()
        except Exception as error:
            code = (error.code if isinstance(error, InputError) else str(error) if isinstance(error, VoiceOutputError)
                    else "INPUT_VOICE_RECORDING_INTERRUPTED")
            raise InputError(code, attempted=True, detail={"phase": "recording", "recordStartedAt": started, "recordEndedAt": now()}) from None
        finally:
            self._release_record_key(started)
        return {"recordStartedAt": started, "recordEndedAt": now()}

    def _release_record_key(self, started):
        """The key must come up whatever happened; a key that stays down is reported, never ignored."""
        for _ in range(3):
            with contextlib.suppress(InputError):
                self._keys([("right_alt", False)])
            time.sleep(0.03)
            if not self.user32.GetAsyncKeyState(0xA5) & 0x8000:
                return
        raise InputError("INPUT_VOICE_KEY_STUCK", attempted=True,
                         detail={"phase": "release", "recordStartedAt": started, "recordEndedAt": int(time.time() * 1000)})

    def input_cleared(self):
        return self.draft() is None

    def discard_input(self):
        if self.user32.GetForegroundWindow() != self.hwnd:
            raise InputError("INPUT_FOREGROUND_CHANGED")
        self._combo("ctrl", "a")
        time.sleep(0.08)
        self._combo("delete")
        time.sleep(0.15)


BATCH_DONE = object()


def write_line(result):
    sys.stdout.write(json.dumps(result, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def batch_receiver(cancelled, waiting):
    """Later requests of a batch arrive as lines on stdin; anything else ends it."""
    lines = queue.Queue()

    def pump():
        try:
            while True:
                raw = sys.stdin.buffer.readline(MAX_REQUEST_BYTES + 1)
                if not raw or len(raw) > MAX_REQUEST_BYTES:
                    break
                lines.put(json.loads(raw.decode("utf-8")))
        except Exception:
            pass
        finally:
            lines.put(None)
    threading.Thread(target=pump, daemon=True).start()

    def receive(seconds):
        waiting.set()
        try:
            end = time.monotonic() + seconds
            while not cancelled.is_set():
                remaining = end - time.monotonic()
                if remaining <= 0:
                    return None
                try:
                    item = lines.get(timeout=min(remaining, 0.1))
                except queue.Empty:
                    continue
                return item if isinstance(item, dict) and item.get("operation") in ("text", "health") else None
            return None
        finally:
            waiting.clear()
    return receive


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--parent-pid", type=int, required=True)
    args = parser.parse_args()
    raw = sys.stdin.buffer.readline(MAX_REQUEST_BYTES + 1)
    if len(raw) > MAX_REQUEST_BYTES:
        raise InputError("INPUT_REQUEST_TOO_LARGE")
    request = json.loads(raw.decode("utf-8"))
    if sys.platform != "win32":
        raise InputError("INPUT_WINDOWS_REQUIRED")
    if request.get("operation") == "voice-diagnose":
        # Reads device and window state only; it does not wait for the desktop lock.
        watch_parent(args.parent_pid)
        return execute(args.workspace.resolve(), request, WindowsInput())
    cancelled = threading.Event()
    batch = request.get("operation") == "text" and request.get("hold") is True
    waiting = threading.Event()
    if batch:
        def parent_gone():
            # Mid-segment an orphan must stop at once; between segments it only
            # has to give the foreground back.
            if not waiting.is_set():
                os._exit(6)
            cancelled.set()
            time.sleep(2)
            os._exit(6)
        watch_parent(args.parent_pid, parent_gone)
    elif request.get("operation") == "voice":
        watch_parent(args.parent_pid, cancelled.set)
        answers = queue.Queue()
        def watch_pipe():
            # Lines from the host are answers; a closed pipe cancels the recording.
            try:
                while True:
                    line = sys.stdin.buffer.readline(4096)
                    if not line:
                        break
                    with contextlib.suppress(ValueError):
                        answers.put(json.loads(line.decode("utf-8")))
            finally:
                cancelled.set()
                answers.put(None)
        threading.Thread(target=watch_pipe, daemon=True).start()

        def confirm():
            write_line({"ask": "record"})
            try:
                answer = answers.get(timeout=5)
            except queue.Empty:
                return "INPUT_VOICE_NOT_AUTHORIZED"
            if not isinstance(answer, dict) or answer.get("allowed") is not True:
                return str((answer or {}).get("code") or "INPUT_VOICE_NOT_AUTHORIZED")
            return ""
    else:
        watch_parent(args.parent_pid)
    import ctypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
    kernel.CreateMutexW.restype = ctypes.c_void_p
    kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint]
    kernel.ReleaseMutex.argtypes = [ctypes.c_void_p]
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    mutex = kernel.CreateMutexW(None, False, "Local\\WeChatAgent-Input-Sender-v1")
    if not mutex:
        raise InputError("INPUT_MUTEX_UNAVAILABLE")
    acquired = False
    try:
        acquired = kernel.WaitForSingleObject(mutex, 0) in (0, 128)
        if not acquired:
            raise InputError("INPUT_DESKTOP_BUSY", retryable=True)
        if batch:
            text_batch(args.workspace.resolve(), request, WindowsInput(), batch_receiver(cancelled, waiting), write_line)
            return BATCH_DONE
        return execute(args.workspace.resolve(), request, WindowsInput(), cancelled.is_set,
                       confirm=confirm if request.get("operation") == "voice" else (lambda: ""))
    finally:
        if acquired:
            kernel.ReleaseMutex(mutex)
        kernel.CloseHandle(mutex)


if __name__ == "__main__":
    try:
        data = main()
        result = None if data is BATCH_DONE else {"ok": True, "data": data}
    except Exception as error:
        result = failure(error)
    if result is not None:
        sys.stdout.write(json.dumps(result, ensure_ascii=True))
    else:
        # The batch reader thread may still be blocked on stdin; interpreter
        # shutdown would wait for it. Every result line is already written.
        sys.stdout.flush()
        os._exit(0)
