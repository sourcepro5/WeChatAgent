"""Synthetic voice DBs only; never reads real accounts or makes network calls."""
import base64
import hashlib
import importlib.util
import json
import pathlib
import sqlite3
import sys
import tempfile
import threading
import types
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from wechat_voice_input import VoiceCatalog, voice_info, audio_policy, load_voice_blob, silk_frame_digest

spec = importlib.util.spec_from_file_location('voice_reader_test', pathlib.Path(__file__).with_name('reader-api.py'))
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)

KEY = 'wechat:private:123'
SILK = b'\x02#!SILK_V3\nsynthetic'
FRAMED_SILK = b'\x02#!SILK_V3\x02\x00\x12\x34'


class VoiceBoundaries(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.account = self.root/'account'
        (self.account/'db_storage/message').mkdir(parents=True)
        (self.root/'config').mkdir()
        (self.root/'config/wechatagent.json').write_text(json.dumps({'wechat': {'whitelist': {'private': ['123'], 'groups': []}}}))
        self.policy = {'version': 1, 'plugins': {'speech-recognition': {'enabled': True, 'permissions': ['audio_read'], 'chats': [KEY]}}}
        self.save_policy()
        self.active = True
        self.catalog = VoiceCatalog(self.root, self.account, lambda: self.active)
        self.message = {'localType': 34, 'senderUsername': 'contact-alpha', 'localId': 7, 'serverId': '123456789012345678', 'createTime': 100, 'fullText': '<msg><voicemsg voicelength="2500"/></msg>'}
        self.payload = api.push_payload('contact-alpha', self.message, {}, 'owner-account')
        self.ref = self.catalog.remember('contact-alpha', self.payload, KEY)

    def save_policy(self):
        (self.root/'config/plugins.json').write_text(json.dumps(self.policy))

    def shard(self, name='media_0.db', blob=SILK, talker='contact-alpha', local_id=7):
        file = self.account/'db_storage/message'/name
        connection = sqlite3.connect(file)
        connection.executescript('CREATE TABLE Name2Id(user_name TEXT); CREATE TABLE VoiceInfo(chat_name_id INTEGER,local_id INTEGER,voice_data BLOB);')
        connection.execute('INSERT INTO Name2Id(rowid,user_name) VALUES(1,?)', (talker,))
        connection.execute('INSERT INTO VoiceInfo VALUES(1,?,?)', (local_id, blob))
        connection.commit()
        connection.close()
        return file

    def nt(self):
        def connect(file, *_):
            connection = sqlite3.connect(file)
            return connection, connection.cursor()
        return types.SimpleNamespace(derive_database_key=lambda *_: ('', ''), connect_nt_db=connect)

    def test_voice_payload_is_bounded_metadata_and_excludes_xml_and_self_messages(self):
        self.assertEqual(self.payload['content'], '[语音，尚未转写]')
        self.assertEqual(self.payload['voice']['durationSeconds'], 2.5)
        self.assertNotIn('voicemsg', json.dumps(self.payload))
        self.assertIsNone(api.push_payload('contact-alpha', {**self.message, 'isSend': True}, {}, 'owner-account'))
        self.assertIsNone(voice_info('<!DOCTYPE msg><msg><voicemsg voicelength="1"/></msg>'))
        self.assertIsNone(voice_info('<msg><voicemsg voicelength="60001"/></msg>'))

    def test_disabled_plugin_wrong_chat_account_or_missing_grant_never_returns_audio(self):
        self.assertTrue(audio_policy(self.root, KEY))
        self.assertTrue(audio_policy(self.root, KEY, 'speech-recognition'))
        self.assertFalse(audio_policy(self.root, KEY, ''))
        self.assertFalse(audio_policy(self.root, KEY, 'other-plugin'))
        with self.assertRaises(PermissionError): self.catalog.record(self.ref['id'], 'wechat:private:456', 'speech-recognition')
        self.policy['plugins']['speech-recognition']['permissions'] = []
        self.save_policy()
        with self.assertRaises(PermissionError): self.catalog.record(self.ref['id'], KEY, 'speech-recognition')
        self.assertIsNone(self.catalog.remember('contact-alpha', self.payload, KEY))
        self.active = False
        with self.assertRaises(PermissionError): self.catalog.record(self.ref['id'], KEY, 'speech-recognition')

    def test_same_local_id_in_another_chat_is_never_selected(self):
        self.shard(talker='another-chat')
        item = {**self.catalog.record(self.ref['id'], KEY, 'speech-recognition'), 'passphrase': 'fixture'}
        with self.assertRaisesRegex(RuntimeError, 'VOICE_AUDIO_NOT_AVAILABLE'): load_voice_blob(self.account, item, self.nt())

    def test_exact_chat_local_id_and_conflicting_shards_are_checked(self):
        self.shard()
        item = {**self.catalog.record(self.ref['id'], KEY, 'speech-recognition'), 'passphrase': 'fixture'}
        self.assertEqual(load_voice_blob(self.account, item, self.nt()), SILK)
        self.shard('media_1.db', SILK+b'different')
        with self.assertRaisesRegex(RuntimeError, 'VOICE_AUDIO_AMBIGUOUS'): load_voice_blob(self.account, item, self.nt())

    def reader(self, sender='contact-alpha', server_id=123456789012345678):
        reader = api.Reader.__new__(api.Reader)
        reader.root, reader.account, reader.voices = self.root, self.account, self.catalog
        reader.voice_slots, reader.passphrase = threading.BoundedSemaphore(2), 'fixture'
        def connections():
            c = sqlite3.connect(':memory:')
            table = 'Msg_'+hashlib.md5(b'contact-alpha').hexdigest()
            c.execute('CREATE TABLE "'+table+'"(local_type INTEGER,real_sender_id INTEGER,local_id INTEGER,create_time INTEGER,server_id INTEGER)')
            c.execute('INSERT INTO "'+table+'" VALUES(34,1,7,100,?)', (server_id,))
            c.execute('CREATE TABLE Name2Id(user_name TEXT)')
            c.execute('INSERT INTO Name2Id(rowid,user_name) VALUES(1,?)', (sender,))
            return [c]
        reader.open_messages = connections
        return reader

    def test_complete_message_identity_and_real_sender_are_verified_before_media_read(self):
        for reader in (self.reader(sender='wxid_other'), self.reader(server_id=999)):
            with self.assertRaisesRegex(RuntimeError, 'VOICE_MESSAGE_IDENTITY_NOT_FOUND'):
                reader.resolve_voice(self.ref['id'], KEY, 'speech-recognition', 'silk')

    def test_silk_response_has_only_bound_audio_and_digest_and_rechecks_revocation(self):
        from unittest.mock import patch
        self.shard()
        with patch.object(api.nt, 'derive_database_key', self.nt().derive_database_key), patch.object(api.nt, 'connect_nt_db', self.nt().connect_nt_db):
            result = self.reader().resolve_voice(self.ref['id'], KEY, 'speech-recognition', 'silk')
            self.assertEqual(base64.b64decode(result['b64']), SILK)
            self.assertEqual(result['conversationKey'], KEY)
            self.assertEqual(result['sha256'], hashlib.sha256(SILK).hexdigest())
            self.assertNotIn('account', result)
            self.assertNotIn('passphrase', result)
        def revoke(*_):
            self.active = False
            return SILK
        with patch.object(api, 'load_voice_blob', revoke):
            with self.assertRaises(PermissionError): self.reader().resolve_voice(self.ref['id'], KEY, 'speech-recognition', 'silk')

    def test_decoder_is_optional_and_requires_no_model(self):
        decoder_spec = importlib.util.spec_from_file_location('voice_decoder_test', pathlib.Path(__file__).with_name('decode-wechat-voice.py'))
        decoder = importlib.util.module_from_spec(decoder_spec)
        decoder_spec.loader.exec_module(decoder)
        from unittest.mock import patch
        with patch.dict(sys.modules, {'pilk': None}), patch.object(decoder, 'wasm_command', return_value=None):
            with self.assertRaisesRegex(RuntimeError, 'VOICE_DECODER_MISSING'): decoder.decode(SILK)

    def test_outgoing_receipt_checks_audio_digest_sender_and_message_identity(self):
        from unittest.mock import patch
        reader = self.reader()
        reader.own_wxid = 'owner-account'
        reader.selected_talkers = lambda: ['contact-alpha']
        reader.sticker_account_active = lambda: self.active
        self.shard(blob=FRAMED_SILK[1:]+b'\xff\xff')
        valid = {**self.message, 'senderUsername': reader.own_wxid, 'isSend': 1}
        reader.messages = lambda *args, **kwargs: [valid]
        expected = hashlib.sha256(FRAMED_SILK[1:]).hexdigest()
        self.assertEqual(silk_frame_digest(FRAMED_SILK[1:]+b'\xff\xff'), expected)
        with self.assertRaisesRegex(RuntimeError, 'VOICE_FORMAT_UNSUPPORTED'):
            silk_frame_digest(FRAMED_SILK[:-1])

        def match(excluded=(), digest=expected):
            return reader.match_outgoing_voice('contact-alpha', reader.own_wxid, 100, 105, set(excluded), digest)

        fake = self.nt()
        with patch.object(api.nt, 'derive_database_key', fake.derive_database_key), patch.object(api.nt, 'connect_nt_db', fake.connect_nt_db):
            self.assertEqual(match(), {'localId': 7, 'createTime': 100, 'serverId': self.message['serverId']})
            self.assertIsNone(match(excluded=[7]))
            self.assertIsNone(match(digest='0'*64))
            for fields in ({'localType': 49}, {'senderUsername': 'someone-else'}, {'isSend': 0},
                           {'serverId': '0'}, {'createTime': 106}):
                reader.messages = lambda *args, **kwargs: [{**valid, **fields}]
                self.assertIsNone(match())
            reader.messages = lambda *args, **kwargs: [valid, {**valid, 'localId': 8}]
            self.assertIsNone(match())  # A missing second media row could be the same clip.
            self.shard('media_1.db', blob=FRAMED_SILK, local_id=8)
            self.assertIsNone(match())
            reader.messages = lambda *args, **kwargs: [valid]
            with self.assertRaises(PermissionError):
                reader.match_outgoing_voice('other-chat', reader.own_wxid, 100, 105, set(), expected)
            self.active = False
            with self.assertRaises(PermissionError):
                match()

    def test_outgoing_receipt_uses_actual_sender_for_legacy_directory_identity(self):
        from unittest.mock import patch
        reader = self.reader()
        reader.account = self.root / 'wxid_owner_a123'
        reader.own_wxid = reader.account.name
        reader.selected_talkers = lambda: ['contact-alpha']
        reader.sticker_account_active = lambda: True
        reader.messages = lambda *args, **kwargs: [
            {**self.message, 'senderUsername': 'wxid_owner', 'isSend': 1}
        ]
        digest = silk_frame_digest(FRAMED_SILK)
        with patch.object(api, 'load_voice_blob', return_value=FRAMED_SILK):
            match = reader.match_outgoing_voice('contact-alpha', reader.own_wxid, 100, 105, set(), digest)
            self.assertEqual(match['serverId'], self.message['serverId'])
            with self.assertRaises(PermissionError):
                reader.match_outgoing_voice('contact-alpha', 'wxid_owner', 100, 105, set(), digest)

    # --- the receipt of a foreground recording: matched by what the clip sounds like ---
    @staticmethod
    def clip(seed, frames=60, gain=1.0, lead=0, tail=0, noise=0):
        """Speech-like PCM: a level that changes every 100 ms, from a seeded sequence. lead and tail are silence, in 100 ms."""
        import array
        import math
        import random
        levels, state = [], seed
        for _ in range(frames):
            state = (state * 1103515245 + 12345) % 2 ** 31
            levels.append((80, 300, 1200, 2500, 4000, 6000, 9000, 12000)[(state >> 16) % 8])
        rng = random.Random(seed * 7 + 1)
        samples = array.array('h', bytes(lead * 3200))
        for index, level in enumerate(levels):
            for offset in range(1600):
                value = gain * level * math.sin((index * 1600 + offset) / 5) + (rng.uniform(-noise, noise) if noise else 0)
                samples.append(int(max(-32768, min(32767, value))))
        samples.extend(array.array('h', bytes(tail * 3200)))
        return samples.tobytes()

    def test_level_contour_follows_the_clip_and_ignores_gain_delay_and_noise(self):
        from wechat_voice_input import loudness_envelope, envelope_similarity, required_score, RECORDED_OTHER_SCORE
        played = self.clip(1)
        reference = loudness_envelope(played)
        self.assertEqual(len(reference), 120)  # 6 s, one value per 50 ms
        self.assertEqual(loudness_envelope(bytes(32000)), bytes(20))
        self.assertLessEqual(max(loudness_envelope(b'\xff\x7f' * 16000)), 90)
        self.assertEqual(loudness_envelope(played + b'\x01'), reference)  # an odd trailing byte is ignored
        self.assertEqual(envelope_similarity(reference, reference), (1.0, 1.0, 120))
        # A short stretch must follow more closely than a long one before it counts.
        self.assertEqual((required_score(120), required_score(30), required_score(40) > required_score(60)), (0.75, 0.92, True))
        # As WeChat records it: starts before playback, runs on after it, quieter, with some noise.
        for recorded in (self.clip(1, lead=4, tail=6, gain=0.5), self.clip(1, lead=7, tail=3, gain=0.3, noise=150), self.clip(1, lead=0, tail=12)):
            score, coverage, frames = envelope_similarity(reference, loudness_envelope(recorded))
            self.assertGreaterEqual(score, 0.9)
            self.assertEqual((coverage, frames), (1.0, 120))
        # The beginning lost because recording started late.
        score, coverage, _ = envelope_similarity(reference, loudness_envelope(played[3 * 3200:]))
        self.assertGreaterEqual(score, 0.9)
        self.assertEqual(coverage, 0.95)
        # Other speech of the same length, silence and a steady tone are not this clip.
        for other in (self.clip(2), self.clip(3, lead=4, tail=6), self.clip(9, gain=0.5)):
            self.assertLess(envelope_similarity(reference, loudness_envelope(other))[0], RECORDED_OTHER_SCORE)
        self.assertEqual(envelope_similarity(reference, bytes(40)), (0.0, 0.0, 0))
        self.assertEqual(envelope_similarity(reference, loudness_envelope(self.clip(1)[:3200])), (0.0, 0.0, 0))  # too little to compare
        # A recording cut short matches what it contains; coverage shows how much that is.
        score, coverage, frames = envelope_similarity(reference, loudness_envelope(self.clip(1, lead=4)[:(4 + 12) * 3200]))
        self.assertGreaterEqual(score, required_score(frames))
        self.assertEqual((coverage, frames), (0.2, 24))

    def test_an_envelope_in_a_query_decodes_with_or_without_padding(self):
        from wechat_voice_input import decode_envelope
        for length in range(28, 40):  # every remainder of length % 3
            data = bytes((index * 37) % 91 for index in range(length))
            padded = base64.urlsafe_b64encode(data).decode()
            self.assertEqual(decode_envelope(padded), data)
            self.assertEqual(decode_envelope(padded.rstrip("=")), data)  # as Node's base64url writes it
        for bad in ("", "a", "ab+/", "ab cd", "abcde", None, "a" * 2001, "ab==="):
            self.assertEqual(decode_envelope(bad), b"", bad)

    def test_a_recorded_voice_is_matched_by_audio_not_by_time(self):
        from unittest.mock import patch
        from wechat_voice_input import loudness_envelope
        reader = self.reader()
        reader.own_wxid = 'owner-account'
        reader.selected_talkers = lambda: ['filehelper']
        reader.sticker_account_active = lambda: self.active
        played = loudness_envelope(self.clip(1))
        audio = {5: self.clip(1, lead=4, tail=6, gain=0.5), 6: self.clip(2, lead=4, tail=6), 7: self.clip(1, lead=3, tail=5, gain=0.4),
                 8: self.clip(1, lead=4)[:(4 + 12) * 3200], 9: self.clip(1, lead=4, tail=100)}
        sent = lambda local_id, **fields: {'localType': 34, 'isSend': 1, 'senderUsername': reader.own_wxid, 'localId': local_id,
                                           'serverId': str(900000000000000000 + local_id), 'createTime': 102, **fields}
        rows, unreadable = [], set()
        reader.messages = lambda *args, **kwargs: list(rows)

        def blob(account, record, nt, deadline=None):
            if record['localId'] in unreadable:
                raise RuntimeError('VOICE_AUDIO_NOT_AVAILABLE')
            return b'clip-%d' % record['localId']
        reader.decode_voice_pcm = lambda raw: audio[int(raw.split(b'-')[1])]

        def match(excluded=()):
            return reader.match_recorded_voice('filehelper', reader.own_wxid, 100, 140, set(excluded), played)

        with patch.object(api, 'load_voice_blob', blob):
            self.assertEqual(match(), {'match': None, 'reason': 'none', 'candidates': 0})
            rows[:] = [sent(5)]
            found = match()
            self.assertEqual((found['reason'], found['candidates']), ('matched', 1))
            self.assertEqual({key: found['match'][key] for key in ('localId', 'serverId', 'createTime', 'coverage')},
                             {'localId': 5, 'serverId': '900000000000000005', 'createTime': 102, 'coverage': 1.0})
            self.assertGreaterEqual(found['match']['score'], 0.9)
            self.assertEqual(found['match']['durationMs'], 7000)
            # A voice message sent by hand in the same seconds does not confuse the match ...
            rows[:] = [sent(6), sent(5)]
            self.assertEqual(match()['match']['localId'], 5)
            # ... and can never stand in for a recording that was not sent.
            rows[:] = [sent(6)]
            self.assertEqual(match(), {'match': None, 'reason': 'mismatch', 'candidates': 1})
            # A much longer recording that merely begins like the clip is something else.
            rows[:] = [sent(9)]
            self.assertEqual(match()['reason'], 'mismatch')
            # Two messages that both sound like the clip: no decision.
            rows[:] = [sent(5), sent(7)]
            self.assertEqual(match()['reason'], 'ambiguous')
            # Written locally, the server has not accepted it yet.
            rows[:] = [sent(5, serverId='0')]
            self.assertEqual(match(), {'match': None, 'reason': 'no-server-id', 'candidates': 1})
            # The row is there, its audio is not yet: asked again later.
            rows[:] = [sent(5)]
            unreadable.add(5)
            self.assertEqual(match()['reason'], 'unreadable')
            unreadable.clear()
            # Messages from before the recording, other senders, other types, other times.
            self.assertEqual(match(excluded=[5])['reason'], 'none')
            for fields in ({'senderUsername': 'someone-else'}, {'isSend': 0}, {'localType': 49}, {'createTime': 141}):
                rows[:] = [sent(5, **fields)]
                self.assertEqual(match()['reason'], 'none')
            # Half a clip is found and reported as such.
            rows[:] = [sent(8)]
            half = match()['match']
            self.assertEqual(half['localId'], 8)
            self.assertLess(half['coverage'], 0.5)
            rows[:] = [sent(5)]
            with self.assertRaises(PermissionError):
                reader.match_recorded_voice('other-chat', reader.own_wxid, 100, 140, set(), played)
            with self.assertRaises(PermissionError):
                reader.match_recorded_voice('filehelper', 'someone-else', 100, 140, set(), played)
            self.active = False
            with self.assertRaises(PermissionError):
                match()


if __name__ == '__main__':
    unittest.main()
