"""Exact-message, account-scoped voice references. Never downloads audio."""
import base64
import hashlib
import json
import math
import pathlib
import re
import threading
import time
import xml.etree.ElementTree as ET

ID = re.compile(r'^[a-f0-9]{64}$')
MAX_SILK_BYTES = 2 * 1024 * 1024
# Level contour of a clip: one value per 50 ms of 16 kHz mono PCM.
ENVELOPE_FRAME = 800
ENVELOPE_MAX = 90
# A recorded clip starts when the record key goes down, a little before playback, and may
# lose its first moments; it is compared at these offsets (in frames: -0.5 s .. +1.2 s).
ENVELOPE_LAGS = range(-10, 25)
# Shortest stretch that is compared at all (1 s) and shortest clip that can be confirmed (1.5 s).
ENVELOPE_MIN_OVERLAP = 20
ENVELOPE_MIN_FRAMES = 30
# A recording may run this much longer than the clip (4 s) and still be that clip.
ENVELOPE_MAX_EXTRA = 80
RECORDED_MATCH_SCORE = 0.75
RECORDED_OTHER_SCORE = 0.5
# Everything this far below a clip's loudest frame counts as equally quiet. A speech codec
# and a microphone chain change near-silence a lot and loud speech very little.
ENVELOPE_RANGE = 30


def required_score(frames):
    """The shorter the compared stretch, the closer it must follow: chance agreement is likelier."""
    return max(RECORDED_MATCH_SCORE, min(0.92, 3.6 / math.sqrt(max(frames, 1) / 2)))


def decode_envelope(text):
    """A level contour as sent in a query: base64url, with or without "=" padding. b'' when malformed."""
    import binascii
    if not isinstance(text, str) or not re.fullmatch(r"[A-Za-z0-9_-]*={0,2}", text) or len(text) > 2000:
        return b""
    text = text.rstrip("=")
    if len(text) % 4 == 1:
        return b""
    try:
        return base64.b64decode(text + "=" * (-len(text) % 4), altchars=b"-_", validate=True)
    except (ValueError, binascii.Error):
        return b""


def loudness_envelope(pcm):
    """One byte per 50 ms of 16-bit little-endian mono PCM: the frame level in dB, 0..90."""
    samples = memoryview(bytes(pcm[:len(pcm) - len(pcm) % 2])).cast('h')
    levels = bytearray()
    for start in range(0, len(samples) - ENVELOPE_FRAME + 1, ENVELOPE_FRAME):
        total = 0
        for value in samples[start:start + ENVELOPE_FRAME]:
            total += value * value
        levels.append(min(ENVELOPE_MAX, int(20 * math.log10(math.sqrt(total / ENVELOPE_FRAME) + 1) + 0.5)))
    return bytes(levels)


# Sample offsets tried for a recording, a quarter of a frame apart.
ENVELOPE_PHASES = (0, 200, 400, 600)


def recorded_similarity(reference, pcm):
    """envelope_similarity of a recording's PCM, at the sub-frame offset where it follows best.

    Returns (score, coverage, frames, total_frames)."""
    best = (0.0, 0.0, 0)
    for phase in ENVELOPE_PHASES:
        result = envelope_similarity(reference, loudness_envelope(pcm[phase * 2:]))
        if result[0] > best[0]:
            best = result
    return (*best, len(pcm) // 2 // ENVELOPE_FRAME)


def _correlation(first, second):
    count = len(first)
    mean_a, mean_b = sum(first) / count, sum(second) / count
    spread_a = sum((value - mean_a) ** 2 for value in first)
    spread_b = sum((value - mean_b) ** 2 for value in second)
    # A flat contour (silence, a steady tone) identifies nothing.
    if spread_a < 4 * count or spread_b < 4 * count:
        return 0.0
    return sum((a - mean_a) * (b - mean_b) for a, b in zip(first, second)) / math.sqrt(spread_a * spread_b)


def envelope_similarity(reference, candidate):
    """How well a recorded clip follows the clip that was played.

    Returns (score, coverage, frames): the best correlation of the two level contours over
    the allowed offsets, the share of the reference that the recording contains, and how
    many frames were compared. A recording cut short still scores high on the part it has;
    coverage tells it apart."""
    best = (0.0, 0.0, 0)
    if not reference or not candidate:
        return best
    reference = bytes(max(value, max(reference) - ENVELOPE_RANGE) for value in reference)
    candidate = bytes(max(value, max(candidate) - ENVELOPE_RANGE, 0) for value in candidate)
    for lag in ENVELOPE_LAGS:
        played = reference[max(0, -lag):]
        heard = candidate[max(0, lag):]
        count = min(len(played), len(heard))
        if count < ENVELOPE_MIN_OVERLAP:
            continue
        score = _correlation(played[:count], heard[:count])
        if score > best[0]:
            best = (score, count / len(reference), count)
    return best


def silk_frame_digest(data):
    """Hash the same SILK stream regardless of Tencent prefix or EOF marker."""
    start = int(data.startswith(b'\x02'))
    if len(data) > MAX_SILK_BYTES or data[start:start+9] != b'#!SILK_V3':
        raise RuntimeError('VOICE_FORMAT_UNSUPPORTED')
    end = len(data)
    offset, frames = start+9, 0
    while offset < end:
        if offset+2 > end:
            raise RuntimeError('VOICE_FORMAT_UNSUPPORTED')
        size = int.from_bytes(data[offset:offset+2], 'little')
        if size == 65535 and offset+2 == end:
            end = offset
            break
        offset += 2+size
        frames += 1
        if not size or offset > end or frames > 3025:
            raise RuntimeError('VOICE_FORMAT_UNSUPPORTED')
    if not frames:
        raise RuntimeError('VOICE_FORMAT_UNSUPPORTED')
    return hashlib.sha256(data[start:end]).hexdigest()


def voice_info(text):
    if not isinstance(text, str) or len(text) > 100000 or re.search(r'<!DOCTYPE|<!ENTITY', text, re.I):
        return None
    try:
        root = ET.fromstring(text)
        node = root.find('voicemsg') if root.tag == 'msg' else root if root.tag == 'voicemsg' else None
        duration = int(node.get('voicelength', '0')) if node is not None else 0
        if not 1 <= duration <= 60000:
            return None
        return {'durationSeconds': duration / 1000}
    except (ET.ParseError, ValueError, TypeError):
        return None


def audio_policy(root, key, plugin_id=None):
    """Whether plugin_id may read voice in this chat. plugin_id=None asks whether
    any plugin may; references are only kept for chats where one can."""
    if not re.fullmatch(r'wechat:(private|group):[1-9]\d*', key or '') or plugin_id is not None and (not isinstance(plugin_id, str) or not re.fullmatch(r'[a-z][a-z0-9-]{0,39}', plugin_id)):
        return False
    try:
        project = json.loads((pathlib.Path(root)/'config/wechatagent.json').read_text(encoding='utf-8-sig'))
        kind, target = key.split(':')[1:]
        if target not in map(str, project.get('wechat', {}).get('whitelist', {}).get('groups' if kind == 'group' else 'private', [])):
            return False
        plugins = json.loads((pathlib.Path(root)/'config/plugins.json').read_text(encoding='utf-8-sig')).get('plugins', {})
        candidates = list(plugins.values()) if plugin_id is None else [plugins.get(plugin_id, {})]
        return any(saved.get('enabled') is True and 'audio_read' in saved.get('permissions', []) and (saved.get('chats') is None or key in saved.get('chats', [])) for saved in candidates)
    except (OSError, ValueError, TypeError, AttributeError):
        return False


class VoiceCatalog:
    def __init__(self, root, account, active):
        self.root, self.account, self.active = pathlib.Path(root), str(pathlib.Path(account).resolve()), active
        self.file = self.root/'state/voices/index.json'
        self.lock = threading.RLock()
        self.records = {}
        if self.file.exists():
            if self.file.is_symlink() or self.file.stat().st_size > 2*1024*1024:
                raise RuntimeError('VOICE_INDEX_INVALID')
            value = json.loads(self.file.read_text(encoding='utf-8-sig'))
            if value.get('version') != 1 or not isinstance(value.get('entries'), dict):
                raise RuntimeError('VOICE_INDEX_INVALID')
            self.records = value['entries']

    def remember(self, talker, payload, key):
        info = payload.get('voice', {})
        if not self.active() or not audio_policy(self.root, key) or not ID.fullmatch(payload.get('rawid', '')):
            return None
        if not isinstance(info.get('localId'), int) or info['localId'] <= 0 or not isinstance(info.get('createTime'), int) or info['createTime'] <= 0 or not re.fullmatch(r'\d{1,20}', str(info.get('serverId', ''))):
            return None
        voice_id = hashlib.sha256((self.account+'\0'+talker+'\0'+payload['rawid']).encode()).hexdigest()
        record = {**info, 'talker': talker, 'sender': payload['talkerId'], 'account': self.account, 'conversationKey': key}
        with self.lock:
            self.records[voice_id] = record
            while len(self.records) > 1000:
                self.records.pop(next(iter(self.records)))
            self.file.parent.mkdir(parents=True, exist_ok=True)
            temp = self.file.with_suffix('.tmp')
            temp.write_text(json.dumps({'version': 1, 'entries': self.records}), encoding='utf-8')
            temp.replace(self.file)
        return {'id': voice_id, 'durationSeconds': info['durationSeconds']}

    def record(self, voice_id, key, plugin_id):
        if not ID.fullmatch(voice_id or '') or not self.active() or not audio_policy(self.root, key, plugin_id):
            raise PermissionError('VOICE_REFERENCE_NOT_ALLOWED')
        with self.lock:
            item = dict(self.records.get(voice_id, {}))
        if item.get('account') != self.account or item.get('conversationKey') != key:
            raise PermissionError('VOICE_REFERENCE_NOT_ALLOWED')
        return item


def load_voice_blob(account, record, nt, *, deadline=None):
    """Query only this chat/local ID; reject conflicting payloads across shards."""
    folder = pathlib.Path(account)/'db_storage/message'
    shards = sorted(p for p in folder.glob('media_*.db') if re.fullmatch(r'media_\d+\.db', p.name))
    if len(shards) > 64:
        raise RuntimeError('VOICE_SHARD_LIMIT')
    blobs = {}
    if deadline is None:
        deadline = time.monotonic()+5
    for shard in shards:
        if time.monotonic() >= deadline:
            raise RuntimeError('VOICE_DATABASE_TIMEOUT')
        if shard.is_symlink() or getattr(shard.lstat(), 'st_file_attributes', 0) & 0x400:
            raise PermissionError('VOICE_DATABASE_LINK_REJECTED')
        connection = None
        try:
            key, salt = nt.derive_database_key(str(shard), '', '', record['passphrase'])
            connection, cursor = nt.connect_nt_db(str(shard), key, salt)
            connection.set_progress_handler(lambda: int(time.monotonic() >= deadline), 1000)
            cursor.execute('PRAGMA query_only=ON')
            cursor.execute('PRAGMA busy_timeout=1000')
            rows = cursor.execute('SELECT v.voice_data FROM VoiceInfo v JOIN Name2Id n ON n.rowid=v.chat_name_id WHERE n.user_name=? AND v.local_id=? AND length(v.voice_data) BETWEEN 1 AND ? LIMIT 2', (record['talker'], record['localId'], MAX_SILK_BYTES)).fetchall()
            for (blob,) in rows:
                blob = bytes(blob)
                if not (blob.startswith(b'#!SILK_V3') or blob.startswith(b'\x02#!SILK_V3')):
                    raise RuntimeError('VOICE_FORMAT_UNSUPPORTED')
                blobs[hashlib.sha256(blob).hexdigest()] = blob
        finally:
            if connection is not None:
                connection.close()
    if len(blobs) != 1:
        raise RuntimeError('VOICE_AUDIO_NOT_AVAILABLE' if not blobs else 'VOICE_AUDIO_AMBIGUOUS')
    return next(iter(blobs.values()))


def audio_result(voice_id, key, data, format, duration, sample_rate=0):
    return {'id': voice_id, 'conversationKey': key, 'b64': base64.b64encode(data).decode('ascii'),
            'sha256': hashlib.sha256(data).hexdigest(), 'mime': 'audio/wav' if format == 'wav' else 'audio/silk',
            'filename': 'voice.'+format, 'sampleRate': sample_rate, 'durationSeconds': duration}
