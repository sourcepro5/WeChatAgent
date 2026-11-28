"""Play PCM into a dedicated VB-CABLE endpoint using the Windows audio API."""
import array
import contextlib
import ctypes
from ctypes import wintypes
import math
import time

SAMPLE_RATE = 16000
BYTE_RATE = SAMPLE_RATE * 2
MAX_PCM_BYTES = BYTE_RATE * 59
CABLE_MODEL = "VB-Audio Virtual Cable"
PLAYBACK_ENDPOINT = "CABLE Input"
CAPTURE_ENDPOINT = "CABLE Output"
# Default device and default communications device, as WeChat may use either.
DEFAULT_CAPTURE_ROLES = (("defaultCapture", 0x2000 + 21), ("defaultCommunications", 0x2000 + 23))
DEFAULT_CAPTURE_QUERIES = tuple(query for _, query in DEFAULT_CAPTURE_ROLES)
# Self-check tone: half a second at 440 Hz, and the lowest level that counts as "heard".
CHECK_TONE_SECONDS = 0.5
CHECK_TONE_AMPLITUDE = 8000
CHECK_MIN_LEVEL = 0.05


class VoiceOutputError(Exception):
    pass


class WaveCaps(ctypes.Structure):
    _fields_ = [
        ("manufacturer", wintypes.WORD), ("product", wintypes.WORD), ("driver_version", wintypes.UINT),
        ("name", wintypes.WCHAR * 32), ("formats", wintypes.DWORD), ("channels", wintypes.WORD),
        ("reserved", wintypes.WORD),
    ]


class WaveOutCaps(WaveCaps):
    _fields_ = [("support", wintypes.DWORD)]


class WaveFormat(ctypes.Structure):
    _pack_ = 1
    _fields_ = [
        ("format", wintypes.WORD), ("channels", wintypes.WORD), ("rate", wintypes.DWORD),
        ("byte_rate", wintypes.DWORD), ("block_align", wintypes.WORD), ("bits", wintypes.WORD),
        ("extra_size", wintypes.WORD),
    ]


class WaveHeader(ctypes.Structure):
    _fields_ = [
        ("data", ctypes.c_void_p), ("length", wintypes.DWORD), ("bytes_recorded", wintypes.DWORD),
        ("user", ctypes.c_size_t), ("flags", wintypes.DWORD), ("loops", wintypes.DWORD),
        ("next", ctypes.c_void_p), ("reserved", ctypes.c_size_t),
    ]


def cable_name(endpoint):
    # The Windows MME name field contains at most 31 characters.
    return f"{endpoint} ({CABLE_MODEL})"[:31]


def device_names(count, get_caps, caps_type):
    names = []
    for index in range(count()):
        caps = caps_type()
        names.append(caps.name if get_caps(index, ctypes.byref(caps), ctypes.sizeof(caps)) == 0 else "")
    return names


def cable_device(count, get_caps, caps_type, endpoint):
    expected = cable_name(endpoint)
    matches = [index for index, name in enumerate(device_names(count, get_caps, caps_type)) if name == expected]
    if len(matches) != 1:
        raise VoiceOutputError("VOICE_CABLE_NOT_READY")
    return matches[0]


def cable_problem(report):
    """A missing or doubled cable endpoint, as a specific code; '' when both ends are there.

    The system's default microphones are not required: WeChat can be given CABLE Output as
    its own input in Windows' per-app sound settings while every other program keeps the
    physical microphone. Whether WeChat really records from the cable is proven by a sent
    clip whose receipt matches, not by this report."""
    for side, code in (("playback", "PLAYBACK"), ("capture", "CAPTURE")):
        if report[side]["count"] == 0:
            return f"VOICE_CABLE_{code}_MISSING"
        if report[side]["count"] > 1:
            return f"VOICE_CABLE_{code}_DUPLICATE"
    return ""


def system_route(report):
    """'cable' when both system default microphones are CABLE Output (the earlier setup, in which
    a WeChat left on "Default" records from the cable), otherwise 'physical'."""
    return "cable" if report["defaultCapture"]["cable"] and report["defaultCommunications"]["cable"] else "physical"


def tone(seconds=CHECK_TONE_SECONDS, amplitude=CHECK_TONE_AMPLITUDE, frequency=440):
    count = int(SAMPLE_RATE * seconds)
    return array.array("h", (int(amplitude * math.sin(2 * math.pi * frequency * index / SAMPLE_RATE))
                             for index in range(count))).tobytes()


def loudest_level(pcm, window=SAMPLE_RATE // 5):
    """Highest RMS of any 200 ms stretch, as a fraction of full scale."""
    samples = array.array("h")
    samples.frombytes(pcm[:len(pcm) - len(pcm) % 2])
    best = 0.0
    for start in range(0, max(len(samples) - window + 1, 1), window // 2):
        part = samples[start:start + window]
        if part:
            best = max(best, math.sqrt(sum(value * value for value in part) / len(part)))
    return best / 32768


class VoiceCable:
    def __init__(self):
        self.audio = ctypes.WinDLL("winmm")
        self.audio.waveInMessage.argtypes = (
            ctypes.c_void_p, wintypes.UINT, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD),
        )
        for opener in (self.audio.waveOutOpen, self.audio.waveInOpen):
            opener.argtypes = (
                ctypes.POINTER(ctypes.c_void_p), wintypes.UINT, ctypes.POINTER(WaveFormat),
                ctypes.c_size_t, ctypes.c_size_t, wintypes.DWORD,
            )
        for call in (self.audio.waveOutPrepareHeader, self.audio.waveOutWrite, self.audio.waveOutUnprepareHeader,
                     self.audio.waveInPrepareHeader, self.audio.waveInAddBuffer, self.audio.waveInUnprepareHeader):
            call.argtypes = (ctypes.c_void_p, ctypes.POINTER(WaveHeader), wintypes.UINT)
        for call in (self.audio.waveOutReset, self.audio.waveOutClose, self.audio.waveInStart, self.audio.waveInReset,
                     self.audio.waveInClose):
            call.argtypes = (ctypes.c_void_p,)

    def _playback(self):
        return cable_device(self.audio.waveOutGetNumDevs, self.audio.waveOutGetDevCapsW, WaveOutCaps, PLAYBACK_ENDPOINT)

    def _capture(self):
        return cable_device(self.audio.waveInGetNumDevs, self.audio.waveInGetDevCapsW, WaveCaps, CAPTURE_ENDPOINT)

    def device(self):
        """The CABLE Input playback device; both cable endpoints must exist exactly once."""
        output = self._playback()
        self._capture()
        return output

    def describe(self):
        """Read-only report of the audio route, item by item. A missing device is reported, not raised."""
        outputs = device_names(self.audio.waveOutGetNumDevs, self.audio.waveOutGetDevCapsW, WaveOutCaps)
        inputs = device_names(self.audio.waveInGetNumDevs, self.audio.waveInGetDevCapsW, WaveCaps)
        playback, capture = cable_name(PLAYBACK_ENDPOINT), cable_name(CAPTURE_ENDPOINT)
        report = {"playback": {"expected": playback, "count": outputs.count(playback)},
                  "capture": {"expected": capture, "count": inputs.count(capture)}}
        for role, query in DEFAULT_CAPTURE_ROLES:
            device, flags = wintypes.DWORD(), wintypes.DWORD()
            failed = self.audio.waveInMessage(ctypes.c_void_p(0xFFFFFFFF), query, ctypes.byref(device), ctypes.byref(flags))
            name = inputs[device.value] if not failed and device.value < len(inputs) else ""
            report[role] = {"name": name, "cable": bool(name) and name == capture}
        report["problem"] = cable_problem(report)
        report["systemRoute"] = system_route(report)
        return report

    @contextlib.contextmanager
    def prepare(self, pcm, device=None):
        if device is None:
            device = self.device()
        handle = ctypes.c_void_p()
        fmt = WaveFormat(1, 1, SAMPLE_RATE, BYTE_RATE, 2, 16, 0)
        if self.audio.waveOutOpen(ctypes.byref(handle), device, ctypes.byref(fmt), 0, 0, 0):
            raise VoiceOutputError("VOICE_CABLE_PLAYBACK_FAILED")
        samples = ctypes.create_string_buffer(pcm)
        header = WaveHeader(ctypes.addressof(samples), len(pcm))
        size = ctypes.sizeof(header)
        try:
            if self.audio.waveOutPrepareHeader(handle, ctypes.byref(header), size):
                raise VoiceOutputError("VOICE_CABLE_PLAYBACK_FAILED")
            try:
                def play(guard):
                    if self.audio.waveOutWrite(handle, ctypes.byref(header), size):
                        raise VoiceOutputError("VOICE_CABLE_PLAYBACK_FAILED")
                    deadline = time.monotonic() + len(pcm) / BYTE_RATE + 2
                    while not header.flags & 1:  # WHDR_DONE
                        guard()
                        if time.monotonic() >= deadline:
                            raise VoiceOutputError("VOICE_CABLE_PLAYBACK_TIMEOUT")
                        time.sleep(0.05)
                yield play
            finally:
                if header.flags & 16:  # WHDR_INQUEUE
                    self.audio.waveOutReset(handle)
                self.audio.waveOutUnprepareHeader(handle, ctypes.byref(header), size)
        finally:
            self.audio.waveOutClose(handle)

    def loopback(self, pcm):
        """Play pcm into CABLE Input while capturing CABLE Output; returns what was captured.

        Only the two cable endpoints are opened. Nothing is sent to any program, and the
        default-device settings are not required, so a wrong default can be told apart from a dead cable."""
        playback, capture = self._playback(), self._capture()
        handle = ctypes.c_void_p()
        fmt = WaveFormat(1, 1, SAMPLE_RATE, BYTE_RATE, 2, 16, 0)
        if self.audio.waveInOpen(ctypes.byref(handle), capture, ctypes.byref(fmt), 0, 0, 0):
            raise VoiceOutputError("VOICE_CABLE_CAPTURE_FAILED")
        room = ctypes.create_string_buffer(len(pcm) + BYTE_RATE)
        header = WaveHeader(ctypes.addressof(room), len(room))
        size = ctypes.sizeof(header)
        try:
            if self.audio.waveInPrepareHeader(handle, ctypes.byref(header), size):
                raise VoiceOutputError("VOICE_CABLE_CAPTURE_FAILED")
            try:
                if self.audio.waveInAddBuffer(handle, ctypes.byref(header), size) or self.audio.waveInStart(handle):
                    raise VoiceOutputError("VOICE_CABLE_CAPTURE_FAILED")
                time.sleep(0.15)
                with self.prepare(pcm, playback) as play:
                    play(lambda: None)
                time.sleep(0.3)
            finally:
                self.audio.waveInReset(handle)  # returns the buffer with what was captured so far
                recorded = room.raw[:header.bytes_recorded]
                self.audio.waveInUnprepareHeader(handle, ctypes.byref(header), size)
        finally:
            self.audio.waveInClose(handle)
        return recorded

    def self_check(self):
        """Send a short tone through the cable and measure what comes back. No message is sent."""
        played = tone()
        level = loudest_level(self.loopback(played))
        expected = CHECK_TONE_AMPLITUDE / math.sqrt(2) / 32768
        return {"heard": level >= CHECK_MIN_LEVEL, "level": round(level, 4), "expectedLevel": round(expected, 4),
                "toneMs": int(CHECK_TONE_SECONDS * 1000)}
