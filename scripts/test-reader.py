"""Focused boundary checks for the outer adapter; no local data fixtures."""
import importlib.util
import pathlib
import queue
import threading
import hashlib
import sqlite3
from collections import OrderedDict
import unittest
import xml.etree.ElementTree as ET
import tempfile
import io
import concurrent.futures
from unittest.mock import patch
from PIL import Image

spec = importlib.util.spec_from_file_location('reader_api', pathlib.Path(__file__).with_name('reader-api.py'))
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)


class ReaderBoundaries(unittest.TestCase):
    def image_reader_fixture(self):
        temporary=tempfile.TemporaryDirectory();self.addCleanup(temporary.cleanup)
        reader=api.Reader.__new__(api.Reader);reader.root=pathlib.Path(temporary.name);reader.account=pathlib.Path('fixture-account')
        reader.image_dir=reader.root;reader.image_index={'a'*64:{'account':'fixture-account','talker':'fixture','localType':47}};reader.image_talker_allowed=lambda _:True
        reader.lock=threading.Lock();reader.image_jobs={};reader.names={};reader.image_error=''
        reader.image_executor=concurrent.futures.ThreadPoolExecutor(max_workers=2)
        self.addCleanup(lambda:reader.image_executor.shutdown(wait=True,cancel_futures=True))
        return reader

    def test_image_worker_receives_a_budget_under_the_frontend_timeout(self):
        import json
        reader=self.image_reader_fixture()
        from types import SimpleNamespace
        with patch.object(api.subprocess,'run',return_value=SimpleNamespace(returncode=0,stdout=json.dumps({'b64':'fixture'}))) as run:
            self.assertEqual(reader.resolve_image('a'*64)['b64'],'fixture')
            self.assertGreater(run.call_args.kwargs['timeout'],0)
            self.assertLessEqual(run.call_args.kwargs['timeout'],11)
        self.assertEqual(reader.resolve_image('a'*64)['b64'],'fixture')

    def test_image_queue_is_bounded_and_reports_busy_without_starting_another_worker(self):
        reader=self.image_reader_fixture()
        reader.image_jobs={str(n):concurrent.futures.Future() for n in range(4)}
        with patch.object(reader.image_executor,'submit') as submit:
            with self.assertRaisesRegex(RuntimeError,'IMAGE_PROCESS_BUSY'):reader.resolve_image('a'*64)
            submit.assert_not_called()

    def test_ordinary_image_cache_is_upgraded_and_internal_source_information_is_not_exposed(self):
        import json
        from types import SimpleNamespace
        reader=self.image_reader_fixture();reader.image_index['a'*64]['localType']=3
        cache=reader.image_dir/('a'*64+'.json');cache.write_text(json.dumps({'b64':'old-thumbnail'}),encoding='utf-8')
        result={'b64':'full-image','sourceQuality':'full','_imageSource':{'version':2,'ids':['b'*32],'fingerprint':'fixture'}}
        with patch.object(api,'image_cache_current',side_effect=[False,True]) as check, \
             patch.object(api.subprocess,'run',return_value=SimpleNamespace(returncode=0,stdout=json.dumps(result))) as run:
            first=reader.resolve_image('a'*64);second=reader.resolve_image('a'*64)
            self.assertEqual(first['b64'],'full-image');self.assertEqual(second,first)
            self.assertNotIn('_imageSource',first);self.assertNotIn('_imageSource',second)
            self.assertEqual(run.call_count,1);self.assertEqual(check.call_count,2)
            self.assertIn('_imageSource',json.loads(cache.read_text(encoding='utf-8')))

    def test_reader_port_denial_reports_binding_error_without_exposing_file_details(self):
        for code in (10013, 10048):
            failure = PermissionError(13, 'private detail must not appear')
            failure.winerror = code
            def denied(address, handler):
                self.assertEqual(address, ('127.0.0.1', 5031))
                raise failure
            with self.assertRaisesRegex(RuntimeError, f'^READER_PORT_UNAVAILABLE port=5031 code={code}$'):
                api.create_reader_server(5031, object(), denied)
        unexpected = OSError(5, 'fixture I/O error')
        def failed(*args): raise unexpected
        with self.assertRaises(OSError) as result: api.create_reader_server(5031, object(), failed)
        self.assertIs(result.exception, unexpected)

    def test_image_worker_error_keeps_only_safe_codes_and_exception_metadata(self):
        import json
        result={'error':'IMAGE_DEPENDENCY_MISSING','exceptionType':'ModuleNotFoundError','module':'wechat_media','detail':'fixture-private-detail'}
        code,details=api.image_worker_failure(json.dumps(result))
        self.assertEqual(code,'IMAGE_DEPENDENCY_MISSING')
        self.assertIn('module=wechat_media',details)
        self.assertNotIn('fixture-private-detail',details)
        code,details=api.image_worker_failure('Traceback\nModuleNotFoundError: fixture-private-detail')
        self.assertEqual(code,'IMAGE_DEPENDENCY_MISSING');self.assertEqual(details,'')
        code,details=api.image_worker_failure('{"error":"fixture-private-detail","module":"C:/fixture/file","exceptionType":"ValueError"}')
        self.assertEqual(code,'IMAGE_RESOLUTION_FAILED');self.assertNotIn('fixture-private-detail',details);self.assertNotIn('C:/fixture',details)
        code,details=api.image_worker_failure(json.dumps({'error':'IMAGE_STICKER_LOCAL_COPY_UNAVAILABLE','reason':'STICKER_CDN_DISABLED','setting':'https://example.invalid/?private-token=fixture'}))
        self.assertIn('reason=STICKER_CDN_DISABLED',details);self.assertIn('setting=wechat.media.allowStickerCdn',details);self.assertNotIn('private-token',details)
        code,details=api.image_worker_failure(json.dumps({'error':'IMAGE_STICKER_LOCAL_COPY_UNAVAILABLE','reason':'https://example.invalid/private-token','setting':'unsafe-setting'}))
        self.assertNotIn('reason=',details);self.assertNotIn('unsafe-setting',details)

    def test_contact_discovery_filters_before_limit_and_keeps_unselected_history_restricted(self):
        reader = api.Reader.__new__(api.Reader)
        reader.names = {**{f'friend-{i}': f'Friend {i}' for i in range(600)},
            'unselected@chatroom': '最菜汤臣一品家族群',
            'duplicate-a@chatroom': 'Same group (3)', 'duplicate-b@chatroom': 'Same group (8)'}
        reader.refresh_names = lambda **kwargs: None
        reader.selected_talkers = lambda: ['friend-0']
        reader.open_messages = lambda: self.fail('Discovery or unselected access must not open message databases')
        groups = reader.contacts(kind='groups', limit=1)
        self.assertEqual(groups[0]['username'], 'unselected@chatroom')
        self.assertFalse(groups[0]['ambiguous'])
        self.assertEqual(reader.contacts('  汤臣  ', 'groups'), groups)
        self.assertEqual(reader.contacts('same GROUP', 'groups', limit=1)[0]['ambiguous'], True)
        self.assertTrue(reader.contacts('duplicate-a', 'groups')[0]['ambiguous'])
        self.assertEqual(len(reader.contacts('Friend', 'private', limit=2)), 2)
        self.assertEqual(len(reader.contacts('汤臣')), 1)
        self.assertEqual(reader.sessions(), [{'username': 'friend-0', 'displayName': 'Friend 0', 'type': 0}])
        with self.assertRaises(PermissionError): reader.messages('unselected@chatroom')

    def test_contact_names_refresh_after_cache_expiry_without_message_scans(self):
        reader = api.Reader.__new__(api.Reader)
        reader.names = {}; reader.names_lock = threading.Lock(); reader.names_refreshed_at = 0
        reader.contact_db = pathlib.Path('fixture-contact.db'); reader.passphrase = 'fixture-secret'
        with patch.object(api.time, 'monotonic', return_value=100) as clock, \
             patch.object(api.nt, 'derive_database_key', return_value=('key', 'salt')), \
             patch.object(api.nt, 'load_contact_names', side_effect=[{'friend': 'Friend'}, {'new@chatroom': 'New group'}]) as load:
            self.assertEqual(reader.contacts(kind='groups'), [])
            clock.return_value = 110
            reader.contacts(kind='groups'); self.assertEqual(load.call_count, 1)
            clock.return_value = 131
            self.assertEqual(reader.contacts(kind='groups')[0]['displayName'], 'New group')
            self.assertEqual(load.call_count, 2)

    def test_sticker_labels_are_persistent_account_and_conversation_bound(self):
        temporary=tempfile.TemporaryDirectory();self.addCleanup(temporary.cleanup)
        reader=api.Reader.__new__(api.Reader);reader.root=pathlib.Path(temporary.name);reader.account=pathlib.Path('fixture-account');reader.names={};reader.lock=threading.Lock()
        (reader.root/'config').mkdir();config=reader.root/'config/wechatagent.json';config.write_text('{"wechat":{"stickers":{"labelCache":true}}}',encoding='utf-8')
        reader.sticker_labels=api.StickerLabels(reader.root/'state/stickers/labels.json')
        image_id='b'*64;reader.image_index={image_id:{'localType':47,'account':'fixture-account','talker':'contact-A'}}
        reader.image_talker_allowed=lambda _:True;reader.image_row=lambda *args:{'imageXml':'<msg><emoji md5="'+'a'*32+'" /></msg>'}
        key='wechat:private:'+api.conversation_id('contact-A',{});label={'id':image_id,'description':'小女孩挥手','tags':['招呼']}
        self.assertEqual(reader.save_labels([label],key)['saved'],1)
        self.assertEqual(reader.labels_for([image_id],key),[label])
        self.assertEqual(api.StickerLabels(reader.sticker_labels.file).get('fixture-account','a'*32)['description'],'小女孩挥手')
        self.assertIsNone(reader.sticker_labels.get('other-account','a'*32))
        before=reader.sticker_labels.file.read_bytes()
        with self.assertRaises(PermissionError):reader.save_labels([label],'wechat:private:other')
        with self.assertRaises(ValueError):reader.save_labels([{**label,'description':'x'*121}],key)
        self.assertEqual(before,reader.sticker_labels.file.read_bytes())
        config.write_text('{"wechat":{"stickers":{"labelCache":false}}}',encoding='utf-8')
        self.assertEqual(reader.labels_for([image_id],key),[]);self.assertEqual(reader.save_labels([label],key)['saved'],0)
        self.assertEqual(before,reader.sticker_labels.file.read_bytes())
    def test_native_appmsg_sticker_receipt_is_subtype_and_resource_bound(self):
        md5='a'*32
        xml='<msg><appmsg><type>8</type><appattach><emoticonmd5>'+md5+'</emoticonmd5></appattach></appmsg></msg>'
        self.assertEqual(api.sticker_receipt_md5(api.APPMSG_STICKER_TYPE,xml),md5)
        self.assertEqual(api.sticker_receipt_md5(49,xml),md5)
        self.assertIsNone(api.sticker_receipt_md5(6*2**32+49,xml))
        self.assertIsNone(api.sticker_receipt_md5(49,xml.replace('<type>8</type>','<type>6</type>')))
        self.assertIsNone(api.sticker_receipt_md5(49,xml.replace('emoticonmd5','md5')))
        self.assertIsNone(api.sticker_receipt_md5(49,'<!DOCTYPE msg>'+xml))
    def setUp(self):
        self.message = {'senderUsername': 'contact-A', 'isSend': 0, 'localType': 1,
            'localId': 1, 'serverId': '99', 'createTime': 12345,
            'fullText': 'A long message ' * 50, 'parsedContent': 'truncated'}

    def test_outgoing_and_unresolved_senders_are_not_forwarded(self):
        for changed in [{'isSend': 1}, {'senderUsername': ''}, {'senderUsername': 'self-A'}]:
            self.assertIsNone(api.push_payload('contact-A', self.message | changed, {}, 'self-A'))

    def test_image_is_typed_and_other_media_is_not_misrepresented_as_text(self):
        image = api.push_payload('contact-A', self.message | {'localType': 3}, {}, 'self-A')
        self.assertEqual(image['type'], 3)
        self.assertEqual(image['content'], '[图片]')
        self.assertEqual(image['image']['localId'], 1)
        self.assertNotIn('fullText', image)
        sticker = api.push_payload('contact-A', self.message | {'localType': 47}, {}, 'self-A')
        self.assertEqual(sticker['image']['localType'], 47)
        for kind in [34, 43, 49, 10000]:
            self.assertIsNone(api.push_payload('contact-A', self.message | {'localType': kind}, {}, 'self-A'))

    def forwarded_xml(self, record, escaped=True):
        msg=ET.Element('msg');app=ET.SubElement(msg,'appmsg')
        ET.SubElement(app,'type').text='19';ET.SubElement(app,'title').text='示例聊天记录'
        container=ET.SubElement(app,'recorditem')
        if escaped:container.text=record
        else:container.append(ET.fromstring(record))
        return ET.tostring(msg,encoding='unicode')

    def quote_xml(self, reply='新回复', text='历史原文', kind='1', source='self-A', member='', nested=False):
        msg=ET.Element('msg');app=ET.SubElement(msg,'appmsg');ET.SubElement(app,'type').text='57'
        ET.SubElement(app,'title').text=reply;ref=ET.SubElement(app,'refermsg')
        for tag,value in {'type':kind,'svrid':'900000000000000001','fromusr':source,'chatusr':member,
                          'displayname':'原发言人','createtime':'12300'}.items():ET.SubElement(ref,tag).text=value
        node=ET.SubElement(ref,'content')
        if nested:node.append(ET.fromstring(text))
        else:node.text=text
        return ET.tostring(msg,encoding='unicode')

    def test_quote_reply_keeps_body_reference_sender_and_large_server_id_for_both_types(self):
        for kind in [49,api.QUOTE_TYPE]:
            payload=api.push_payload('contact-A',self.message|{'localType':kind,'fullText':self.quote_xml('新回复 & <文字>','历史原文')},{},'self-A')
            parsed=payload['quoteReply'];self.assertEqual(payload['content'],'新回复 & <文字>')
            self.assertEqual(payload['talkerId'],'contact-A');self.assertEqual(parsed['reference']['senderId'],'self-A')
            self.assertEqual(parsed['reference']['text'],'历史原文');self.assertEqual(parsed['reference']['messageId'],'900000000000000001')
            self.assertFalse(parsed['reference']['unavailable']);self.assertNotIn('<msg>',payload['content'])
        parsed=api.parse_quote_reply(self.quote_xml(source='room-A@chatroom',member='contact-B'))
        self.assertEqual(parsed['reference']['senderId'],'contact-B');self.assertEqual(parsed['reference']['conversationId'],'room-A@chatroom')
        self.assertEqual(api.parse_quote_reply(self.quote_xml(source='room-A@chatroom'))['reference']['senderId'],'')

    def test_quote_media_does_not_leak_xml_or_claim_to_have_seen_attachments(self):
        for kind,word in [('3','图片'),('34','语音'),('43','视频'),('47','表情包')]:
            parsed=api.parse_quote_reply(self.quote_xml(text='<msg><emoji aeskey="secret" cdnurl="private" /></msg>',kind=kind))
            ref=parsed['reference'];self.assertIn(word,ref['text']);self.assertTrue(ref['unavailable'])
            self.assertNotIn('secret',ref['text']);self.assertNotIn('<msg>',ref['text'])
        for nested in [False,True]:
            xml='<msg><appmsg><type>6</type><title>示例文件.pdf</title><appattach><aeskey>secret</aeskey></appattach></appmsg></msg>'
            text=api.parse_quote_reply(self.quote_xml(text=xml,kind='49',nested=nested))['reference']['text']
            self.assertIn('示例文件.pdf',text);self.assertNotIn('secret',text)
        xml='<msg><appmsg><type>6</type><title>'+'文'*600+'</title></appmsg></msg>'
        self.assertTrue(api.parse_quote_reply(self.quote_xml(text=xml,kind='49'))['reference']['truncated'])

    def test_quote_delivery_row_preserves_server_ids_and_checks_outbound_account_and_group(self):
        group='room-A@chatroom'
        incoming=self.message|{'localType':1,'serverId':900000000000000001,'isSend':False,'fullText':'原话'}
        target=api.quote_delivery_row(group,incoming,'self-A')
        self.assertEqual(target['sourceId'],api.push_payload(group,incoming,{},'self-A')['rawid'])
        self.assertEqual(target['serverId'],'900000000000000001')
        self.assertNotIn('fullText',target)
        sent=self.message|{'localType':api.QUOTE_TYPE,'isSend':True,'senderUsername':'self-A',
                           'fullText':self.quote_xml('回复',source=group,member='contact-B')}
        self.assertEqual(api.quote_delivery_row(group,sent,'self-A')['quote'],
                         {'text':'回复','referenceServerId':'900000000000000001'})
        self.assertNotIn('quote',api.quote_delivery_row('room-B@chatroom',sent,'self-A'))
        self.assertNotIn('quote',api.quote_delivery_row(group,sent,'other-account'))
        self.assertNotIn('sourceId',api.quote_delivery_row(group,incoming|{'isSend':True},'self-A'))

    def test_quote_missing_content_still_delivers_reply_and_nested_quotes_have_limits(self):
        for xml in ['<msg><appmsg><type>57</type><title>仍可接话</title></appmsg></msg>',self.quote_xml(text='null'),self.quote_xml(text='')]:
            parsed=api.parse_quote_reply(xml);self.assertTrue(parsed['reference']['unavailable'])
            self.assertIsNotNone(api.push_payload('contact-A',self.message|{'localType':api.QUOTE_TYPE,'fullText':xml},{},'self-A'))
        xml=self.quote_xml('第二层回复','最初的原文')
        parsed=api.parse_quote_reply(self.quote_xml(text=xml,kind='49'))
        self.assertIn('第二层回复',parsed['reference']['text']);self.assertIn('最初的原文',parsed['reference']['text'])
        for _ in range(5):xml=self.quote_xml(text=xml,kind='49')
        parsed=api.parse_quote_reply(xml);self.assertTrue(parsed['reference']['truncated']);self.assertIn('嵌套引用过深',parsed['reference']['text'])

    def test_quote_rejects_malformed_other_subtypes_and_marks_truncation(self):
        parsed=api.parse_quote_reply(self.quote_xml('回'*5000,'引'*2000))
        self.assertEqual(len(parsed['reply']),4000);self.assertTrue(parsed['truncated'])
        self.assertEqual(len(parsed['reference']['text']),1600);self.assertTrue(parsed['reference']['truncated'])
        for xml in ['<broken>',None,'x'*100001,'<!DOCTYPE msg [<!ENTITY x "secret">]>'+self.quote_xml(),self.quote_xml().replace('<type>57</type>','<type>6</type>')]:
            self.assertIsNone(api.parse_quote_reply(xml))
        for changed in [{'isSend':True},{'senderUsername':''},{'localType':api.FORWARD_TYPE}]:
            self.assertIsNone(api.push_payload('contact-A',self.message|{'localType':api.QUOTE_TYPE,'fullText':self.quote_xml()}|changed,{},'self-A'))

    def test_quote_reader_requeries_full_xml_instead_of_using_the_display_preview(self):
        reader=api.Reader.__new__(api.Reader);reader.names={};reader.own_wxid='self-A';reader.selected_talkers=lambda:['contact-A']
        db=sqlite3.connect(':memory:');self.addCleanup(db.close)
        table='Msg_'+hashlib.md5(b'contact-A').hexdigest();db.execute('CREATE TABLE "'+table+'" (local_id INTEGER,create_time INTEGER,server_id INTEGER,message_content TEXT)')
        xml=self.quote_xml(text='引'*800);db.execute('INSERT INTO "'+table+'" VALUES (1,12345,99,?)',(xml,))
        class Connection:
            def execute(self,*args):return db.execute(*args)
            def close(self):pass
        reader.open_messages=lambda:[Connection()]
        original=api.nt.get_messages;api.nt.get_messages=lambda *args,**kwargs:{'messages':[self.message|{'localType':api.QUOTE_TYPE,'fullText':'preview'}]}
        self.addCleanup(setattr,api.nt,'get_messages',original)
        self.assertEqual(reader.messages('contact-A')[0]['fullText'],xml)

    def test_forwarded_record_preserves_people_time_and_full_xml_from_both_types(self):
        record='<recordinfo><datalist><dataitem datatype="1"><sourcename>联系人A</sourcename><sourcetime>YYYY-MM-DD 12:34</sourcetime><datadesc>第一条 &amp; 第二条</datadesc></dataitem><dataitem datatype="2"><sourcename>联系人B</sourcename></dataitem></datalist></recordinfo>'
        for encoded in [True,False]:
            for kind in [49,api.FORWARD_TYPE]:
                payload=api.push_payload('contact-A',self.message|{'localType':kind,'fullText':self.forwarded_xml(record,encoded)},{},'self-A')
                parsed=payload['forwardedRecord'];self.assertEqual(parsed['items'][0]['sender'],'联系人A')
                self.assertEqual(parsed['items'][0]['time'],'YYYY-MM-DD 12:34')
                self.assertEqual(parsed['items'][0]['text'],'第一条 & 第二条')
                self.assertIn('未提供图片内容',parsed['items'][1]['text'])
                self.assertNotIn('<msg>',payload['content']);self.assertFalse(parsed['truncated'])
        cdata='<msg><appmsg><type>19</type><recorditem><![CDATA['+record+']]></recorditem></appmsg></msg>'
        self.assertEqual(len(api.parse_forwarded_record(cdata)['items']),2)

    def test_forwarded_nested_records_are_flattened_in_order_with_explicit_depth(self):
        nested='<recordinfo><datalist><dataitem datatype="1"><sourcename>联系人B</sourcename><datadesc>嵌套正文</datadesc></dataitem></datalist></recordinfo>'
        info=ET.Element('recordinfo');items=ET.SubElement(info,'datalist');row=ET.SubElement(items,'dataitem',datatype='14')
        ET.SubElement(row,'sourcename').text='联系人A';ET.SubElement(row,'recordxml').text=nested
        parsed=api.parse_forwarded_record(self.forwarded_xml(ET.tostring(info,encoding='unicode')))
        self.assertEqual([item['depth'] for item in parsed['items']],[0,1]);self.assertEqual(parsed['items'][1]['text'],'嵌套正文')

    def test_forwarded_limits_and_invalid_xml_do_not_admit_other_appmsgs_or_entities(self):
        info=ET.Element('recordinfo');items=ET.SubElement(info,'datalist')
        for i in range(70):
            row=ET.SubElement(items,'dataitem',datatype='1');ET.SubElement(row,'sourcename').text='联系人A';ET.SubElement(row,'datadesc').text=str(i)
        parsed=api.parse_forwarded_record(self.forwarded_xml(ET.tostring(info,encoding='unicode')))
        self.assertEqual(len(parsed['items']),50);self.assertTrue(parsed['truncated'])
        for record in ['<!DOCTYPE recordinfo [<!ENTITY x SYSTEM "file:///not-read">]><recordinfo>&x;</recordinfo>','<broken>','x'*600000]:
            self.assertIsNone(api.parse_forwarded_record(self.forwarded_xml(record)))
        self.assertIsNone(api.parse_forwarded_record('<msg><appmsg><type>6</type><recorditem /></appmsg></msg>'))
        missing=api.parse_forwarded_record('<msg><appmsg><type>19</type><title>仅标题</title></appmsg></msg>')
        self.assertTrue(missing['unavailable']);self.assertEqual(missing['items'],[])

    def test_pat_only_accepts_the_real_actor_and_our_target(self):
        xml = '<msg><appmsg><type>62</type><patinfo><fromusername>contact-A</fromusername><pattedusername>self-A</pattedusername></patinfo></appmsg></msg>'
        row = self.message | {'localType': api.PAT_TYPE, 'fullText': xml}
        payload = api.push_payload('room-A@chatroom', row, {}, 'self-A_ab12')
        self.assertEqual(payload['pat'], {'actor': 'contact-A', 'target': 'self-A'})
        self.assertNotIn('<msg>', payload['content'])
        for changed in [xml.replace('self-A', 'contact-B'), xml.replace('contact-A', 'contact-B'), xml.replace('<type>62', '<type>6'), '<msg>拍了拍我</msg>', '<!DOCTYPE msg [<!ENTITY x "test">]>' + xml]:
            self.assertIsNone(api.push_payload('room-A@chatroom', row | {'fullText': changed}, {}, 'self-A_ab12'))
        self.assertIsNone(api.push_payload('contact-A', row | {'isSend': True}, {}, 'self-A'))

    def test_group_system_pat_derives_its_missing_db_sender_from_the_bound_xml(self):
        xml='<msg><appmsg><type>62</type><patinfo><fromusername>contact-A</fromusername><pattedusername>self-A</pattedusername></patinfo></appmsg></msg>'
        row=self.message|{'localType':api.PAT_TYPE,'senderUsername':'','fullText':xml}
        payload=api.push_payload('room-A@chatroom',row,{'contact-A':'联系人A'},'self-A_ab12')
        self.assertEqual(payload['talkerId'],'contact-A');self.assertEqual(payload['sourceName'],'联系人A')
        self.assertEqual(payload['pat'],{'actor':'contact-A','target':'self-A'})
        self.assertIsNone(api.push_payload('room-A@chatroom',row|{'senderUsername':'contact-B'},{},'self-A_ab12'))
        self.assertIsNone(api.push_payload('room-A@chatroom',row|{'fullText':xml.replace('contact-A','self-A')},{},'self-A_ab12'))
        self.assertIsNone(api.push_payload('room-A@chatroom',row|{'fullText':xml.replace('<pattedusername>self-A','<pattedusername>contact-B')},{},'self-A_ab12'))
        self.assertIsNone(api.push_payload('room-A@chatroom',row|{'localType':1},{},'self-A_ab12'))

    def test_incoming_appmsg_stickers_keep_their_database_identity_and_are_not_dropped(self):
        xml='<msg><appmsg><type>8</type><appattach><emoticonmd5>'+('a'*32)+'</emoticonmd5><totallen>120</totallen></appattach></appmsg></msg>'
        for kind in (49,api.APPMSG_STICKER_TYPE):
            payload=api.push_payload('contact-A',self.message|{'localType':kind,'fullText':xml},{},'self-A')
            self.assertEqual(payload['type'],47);self.assertEqual(payload['image']['localType'],47);self.assertEqual(payload['image']['dbLocalType'],kind)
            self.assertIsNone(api.push_payload('contact-A',self.message|{'localType':kind,'fullText':xml.replace('<type>8','<type>6')},{},'self-A'))
        reader=api.Reader.__new__(api.Reader);reader.names={};reader.image_talker_allowed=lambda _:True
        db=sqlite3.connect(':memory:');self.addCleanup(db.close)
        table='Msg_'+hashlib.md5(b'contact-A').hexdigest();db.execute('CREATE TABLE "'+table+'" (local_type INTEGER,local_id INTEGER,create_time INTEGER,server_id INTEGER,message_content TEXT)')
        db.execute('INSERT INTO "'+table+'" VALUES (49,1,12345,99,?)',(xml,))
        class Connection:
            def execute(self,*args):return db.execute(*args)
            def close(self):pass
        reader.open_messages=lambda:[Connection()]
        descriptor={'localId':1,'createTime':12345,'serverId':99,'localType':47,'dbLocalType':49}
        row=reader.image_row('contact-A',descriptor)
        self.assertEqual(row['localType'],47);self.assertEqual(api.emoji_attributes(row['imageXml'])['md5'],'a'*32)
        with self.assertRaisesRegex(RuntimeError,'IDENTITY_NOT_FOUND'):reader.image_row('contact-A',descriptor|{'dbLocalType':47})

    def test_native_sticker_metadata_is_account_and_conversation_bound_and_excludes_urls(self):
        temporary=tempfile.TemporaryDirectory();self.addCleanup(temporary.cleanup)
        reader=api.Reader.__new__(api.Reader);reader.root=pathlib.Path(temporary.name);reader.account=pathlib.Path('fixture-account');reader.names={}
        reader.lock=threading.Lock();reader.sticker_jobs={};reader.sticker_retry_at={};reader.sticker_executor=concurrent.futures.ThreadPoolExecutor(max_workers=1)
        self.addCleanup(reader.sticker_executor.shutdown,wait=True)
        (reader.root/'config').mkdir();(reader.root/'config/wechatagent.json').write_text('{"wechat":{}}',encoding='utf-8')
        raw=b'GIF89a'+b'fixture-original';md5=hashlib.md5(raw).hexdigest()
        original=api.resolve_sticker_bytes;api.resolve_sticker_bytes=lambda *args,**kwargs:raw;self.addCleanup(setattr,api,'resolve_sticker_bytes',original)
        image_id='b'*64;reader.image_index={image_id:{'localType':47,'account':'fixture-account','talker':'contact-A','createTime':1}}
        reader.image_talker_allowed=lambda _:True
        reader.image_row=lambda *args:{'imageXml':'<msg><emoji md5="'+md5+'" len="100" type="2" width="128" height="128" cdnurl="https://example.invalid/secret" aeskey="private" /></msg>'}
        key='wechat:private:'+api.conversation_id('contact-A',{})
        output=io.BytesIO();Image.new('RGB',(20,16),'red').save(output,format='JPEG')
        for raw in [raw,output.getvalue()]:
            md5=hashlib.md5(raw).hexdigest()
            result=reader.resolve_sticker(image_id,key)
            native=pathlib.Path(result['path']).read_bytes()
            self.assertEqual(result['sourceMd5'],md5);self.assertNotIn('cdnurl',result['fields']);self.assertNotIn('aeskey',result['fields'])
            self.assertEqual(result['fields']['md5'],hashlib.md5(native).hexdigest())
            self.assertEqual(pathlib.Path(result['path']).suffix,'.gif')
            self.assertEqual(result['fields']['len'],len(native))
            if raw.startswith(b'GIF'):self.assertEqual(native,raw)
            else:self.assertTrue(native.startswith((b'GIF87a',b'GIF89a')))
            pathlib.Path(result['path']).write_bytes(b'wrong-resource')
            with self.assertRaisesRegex(RuntimeError,'STICKER_CACHE_INTEGRITY_FAILED'):
                reader.resolve_sticker(image_id,key)
            pathlib.Path(result['path']).write_bytes(native)
        reader.sticker_candidates(key)
        reader.sticker_jobs[image_id].result(timeout=1)
        self.assertEqual(reader.sticker_candidates(key)[0]['id'],image_id)
        with self.assertRaises(PermissionError):reader.resolve_sticker(image_id,'wechat:private:other')
        reader.image_index[image_id]['account']='another-account'
        with self.assertRaises(PermissionError):reader.resolve_sticker(image_id,key)
        self.assertEqual(reader.sticker_candidates(key),[])

    def test_sticker_catalog_preparation_does_not_block_replies_or_offer_failed_assets(self):
        reader=api.Reader.__new__(api.Reader);reader.account=pathlib.Path('fixture-account');reader.names={}
        reader.lock=threading.Lock();reader.sticker_jobs={};reader.sticker_retry_at={};reader.sticker_executor=concurrent.futures.ThreadPoolExecutor(max_workers=1)
        gate=threading.Event();self.addCleanup(reader.sticker_executor.shutdown,wait=True);self.addCleanup(gate.set)
        image_id='b'*64;reader.image_index={image_id:{'localType':47,'account':'fixture-account','talker':'contact-A','createTime':1}}
        reader.image_talker_allowed=lambda _:True
        def prepare(*args):
            gate.wait(2)
            raise RuntimeError('STICKER_NATIVE_FORMAT_UNSUPPORTED')
        reader.resolve_sticker=prepare
        key='wechat:private:'+api.conversation_id('contact-A',{})
        self.assertEqual(reader.sticker_candidates(key),[])

        self.assertFalse(reader.sticker_jobs[image_id].done())
        gate.set()
        with self.assertRaises(RuntimeError):reader.sticker_jobs[image_id].result(timeout=1)
        self.assertEqual(reader.sticker_candidates(key),[])

    def test_temporary_sticker_source_failure_recovers_after_backoff(self):
        reader=api.Reader.__new__(api.Reader);reader.account=pathlib.Path('fixture-account');reader.names={}
        reader.lock=threading.Lock();reader.sticker_jobs={};reader.sticker_retry_at={};reader.sticker_executor=concurrent.futures.ThreadPoolExecutor(max_workers=1)
        self.addCleanup(reader.sticker_executor.shutdown,wait=True)
        image_id='b'*64;reader.image_index={image_id:{'localType':47,'account':'fixture-account','talker':'contact-A','createTime':1}}
        reader.image_talker_allowed=lambda _:True
        attempts=[]
        def prepare(*args):
            attempts.append(1)
            if len(attempts)==1:raise RuntimeError('IMAGE_STICKER_LOCAL_COPY_UNAVAILABLE')
            return {'fields':{'md5':'a'*32}}
        reader.resolve_sticker=prepare
        key='wechat:private:'+api.conversation_id('contact-A',{})
        reader.sticker_candidates(key)
        with self.assertRaises(RuntimeError):reader.sticker_jobs[image_id].result(timeout=1)
        self.assertEqual(reader.sticker_candidates(key),[]);self.assertEqual(len(attempts),1)
        reader.sticker_retry_at[image_id]=0
        reader.sticker_candidates(key);reader.sticker_jobs[image_id].result(timeout=1)
        self.assertEqual(reader.sticker_candidates(key)[0]['id'],image_id);self.assertEqual(len(attempts),2)

    def test_message_identity_includes_the_conversation(self):
        a = api.push_payload('contact-A', self.message, {}, 'self-A')
        b = api.push_payload('contact-B', self.message, {}, 'self-A')
        self.assertNotEqual(a['rawid'], b['rawid'])
        self.assertEqual(a['rawid'], api.push_payload('contact-A', self.message, {}, 'self-A')['rawid'])

    def test_group_sender_and_conversation_are_separate_and_text_is_preserved(self):
        names = {'contact-A': '联系人A', 'room-A@chatroom': '示例群'}
        payload = api.push_payload('room-A@chatroom', self.message, names, 'self-A')
        self.assertEqual(payload['sourceName'], '联系人A')
        self.assertEqual(payload['groupName'], '示例群')
        self.assertEqual(payload['sessionType'], 'group')
        self.assertEqual(payload['content'], self.message['fullText'])

    def test_existing_group_ids_survive_the_reader_change(self):
        self.assertEqual(api.conversation_id('room-A@chatroom', {'room-A@chatroom': '示例群 (12)'}), api.onebot_id('示例群'))
        self.assertEqual(api.conversation_id('contact-A', {'contact-A': '联系人A'}), api.onebot_id('contact-A'))

    def test_explicit_pat_retry_keeps_whitelist_identity_and_deduplication(self):
        reader = api.Reader.__new__(api.Reader)
        reader.names = {}; reader.own_wxid = 'self-A'; reader.lock = threading.Lock()
        receiver = queue.Queue(); reader.clients = {receiver}; reader.seen = OrderedDict()
        reader.selected_talkers = lambda: ['contact-A']
        reader.image_talker_allowed = lambda talker: True
        xml = '<msg><appmsg><type>62</type><patinfo><fromusername>contact-A</fromusername><pattedusername>self-A</pattedusername></patinfo></appmsg></msg>'
        reader.messages = lambda *args, **kwargs: [self.message | {'localType':api.PAT_TYPE,'fullText':xml}]
        descriptor = {'conversationId':api.onebot_id('contact-A'),'localId':1,'createTime':12345,'serverId':'99'}
        self.assertTrue(reader.replay_event(descriptor))
        self.assertFalse(reader.replay_event(descriptor))
        self.assertEqual(receiver.qsize(),1)
        with self.assertRaisesRegex(RuntimeError,'IDENTITY_NOT_FOUND'):
            reader.replay_event(descriptor | {'serverId':'100'})
        with self.assertRaises(PermissionError):
            reader.replay_event(descriptor | {'conversationId':'999'})

    def test_group_sticker_xml_removes_the_verified_sender_prefix(self):
        talker='room-A@chatroom'; reader=api.Reader.__new__(api.Reader)
        reader.names={'contact-A':'联系人A'}; reader.own_wxid='self-A'
        reader.image_talker_allowed=lambda _:True
        xml='<msg><emoji md5="'+'a'*32+'" /></msg>'
        for prefix,expected in [('contact-A: '+chr(10),xml),('unknown-ID: '+chr(10),'unknown-ID: '+chr(10)+xml)]:
            connection=sqlite3.connect(':memory:'); table='Msg_'+hashlib.md5(talker.encode()).hexdigest()
            connection.execute('CREATE TABLE "'+table+'" (local_id INTEGER,create_time INTEGER,server_id INTEGER,local_type INTEGER,message_content TEXT)')
            connection.execute('INSERT INTO "'+table+'" VALUES (1,12345,99,47,?)',(prefix+xml,))
            reader.open_messages=lambda:[connection]
            row=reader.image_row(talker,{'localId':1,'serverId':'99','createTime':12345,'localType':47})
            self.assertEqual(row['imageXml'],expected)


if __name__ == '__main__':
    unittest.main()
