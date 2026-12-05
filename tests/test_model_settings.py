"""Model standby controls use disposable vaults and fake local models only."""
from __future__ import annotations

from http.cookiejar import CookieJar
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from backend.memory import Vault, VaultError
from backend.local_inference import InferenceError, InferenceRuntime
from backend.model_settings import ModelPreference
from backend.server import AidaServer
from semantic import document_hash


class PreferenceTests(unittest.TestCase):
    def test_models_default_off_the_protected_gate_defaults_open_and_only_booleans_persist(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'models.json'
            preference = ModelPreference(path)
            self.assertFalse(preference.enabled); self.assertTrue(preference.include_protected)
            self.assertFalse(preference.vector_recall)
            self.assertFalse(path.exists())
            preference.save(True)
            self.assertEqual(json.loads(path.read_text()), {'version': 5, 'enabled': True, 'provider': 'local',
                                                            'model': '', 'include_protected': True,
                                                            'vector_recall': False})
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertTrue(ModelPreference(path).enabled)
            preference.save(False); self.assertFalse(ModelPreference(path).enabled)
            self.assertFalse(list(Path(directory).glob('*.tmp')))

    def test_corrupt_unsafe_or_linked_preferences_fail_closed_without_rewriting(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'models.json'
            for value in [{'version': True, 'enabled': True}, {'version': 1, 'enabled': 1}, {'version': 1, 'enabled': True, 'text': 'unaccepted'}, []]:
                path.write_text(json.dumps(value)); path.chmod(0o600)
                before = path.read_bytes(); setting = ModelPreference(path)
                self.assertFalse(setting.enabled); self.assertTrue(setting.read_error)
                self.assertFalse(setting.include_protected)
                self.assertEqual(path.read_bytes(), before)
            path.write_text('{"version":1,"enabled":true}'); path.chmod(0o644)
            self.assertFalse(ModelPreference(path).enabled)
            target = Path(directory)/'other.json'; path.rename(target); target.chmod(0o600); path.symlink_to(target)
            self.assertFalse(ModelPreference(path).enabled)
            with self.assertRaises(ValueError): ModelPreference(path).save(True)
            self.assertTrue(json.loads(target.read_text())['enabled'])

    def test_saved_responder_model_and_protected_gate_round_trip(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'models.json'
            # A v1 file predates the gate, so it reads as the gate's default rather than as a stored refusal.
            path.write_text(json.dumps({'version': 1, 'enabled': True})); path.chmod(0o600)
            legacy = ModelPreference(path)
            self.assertTrue(legacy.enabled); self.assertEqual(legacy.provider, 'local')
            self.assertEqual(legacy.model, ''); self.assertTrue(legacy.include_protected); self.assertFalse(legacy.read_error)
            path.write_text(json.dumps({'version': 2, 'enabled': True, 'provider': 'codex', 'include_protected': True}))
            path.chmod(0o600)
            upgraded = ModelPreference(path)
            self.assertEqual(upgraded.provider, 'codex'); self.assertTrue(upgraded.include_protected)
            self.assertEqual(upgraded.model, ''); self.assertFalse(upgraded.read_error)
            # A v3 file predates the recall switch, so it reads as recall off, not as a refusal.
            path.write_text(json.dumps({'version': 3, 'enabled': True, 'provider': 'codex',
                                        'model': 'gpt-6.2-sol', 'include_protected': True}))
            path.chmod(0o600)
            from_v3 = ModelPreference(path)
            self.assertEqual(from_v3.provider, 'codex'); self.assertEqual(from_v3.model, 'gpt-6.2-sol')
            self.assertFalse(from_v3.vector_recall); self.assertFalse(from_v3.read_error)
            upgraded.save(model='gpt-6.2-sol')
            self.assertEqual(ModelPreference(path).snapshot(), {'enabled': True, 'provider': 'codex',
                                                               'model': 'gpt-6.2-sol', 'include_protected': True,
                                                               'vector_recall': False})
            upgraded.save(vector_recall=True)
            self.assertTrue(ModelPreference(path).vector_recall)
            upgraded.save(include_protected=False)
            self.assertFalse(ModelPreference(path).include_protected)
            for value in [{'version': 3, 'enabled': True, 'provider': 'hosted', 'model': '', 'include_protected': False},
                          {'version': 3, 'enabled': True, 'provider': 'codex', 'model': 'not a model name', 'include_protected': False},
                          {'version': 3, 'enabled': True, 'provider': 'codex', 'include_protected': False},
                          {'version': 3, 'enabled': True, 'provider': 'codex', 'model': '', 'include_protected': 'yes'}]:
                path.write_text(json.dumps(value)); path.chmod(0o600)
                setting = ModelPreference(path)
                self.assertTrue(setting.read_error); self.assertFalse(setting.enabled)
                self.assertEqual(setting.provider, 'local'); self.assertEqual(setting.model, '')
            for kwargs in [{'provider': 'claude'}, {'model': 'two words'}, {'include_protected': '1'}, {'enabled': 1}]:
                with self.assertRaises(ValueError): ModelPreference(path).save(**kwargs)


class FakeIndex:
    def __init__(self): self.keys = {}; self.closed = False; self.started = threading.Event()
    def clear(self): self.keys.clear()
    def close(self): self.clear(); self.closed = True
    def has(self, record): return self.keys.get(record['key']) == document_hash(record)
    def index_batch(self, records, cancel):
        self.started.set()
        if not cancel.is_set():
            for record in records: self.keys[record['key']] = document_hash(record)
        return len(records)
    def rank_cached(self, query, records, limit=30): return [(record['key'], 1.) for record in records if self.has(record)]


class RecallPowerTests(unittest.TestCase):
    def test_off_never_constructs_a_model_and_release_preserves_keyword_memory(self):
        vault = Vault(); vault.set_semantic_enabled(False)
        made = []
        def build():
            model = FakeIndex(); made.append(model); return model
        try:
            with patch.dict(os.environ, {'AIDA_SEMANTIC': '1'}), patch('semantic.OnDeviceIndex', side_effect=build):
                vault.create('disposable model standby test')
                record = vault.put_node({'title': 'Cedar observatory', 'body': 'A fictional collaboration'})
                for _ in range(3): self.assertEqual(vault.search('Cedar')['results'][0]['id'], record['id'])
                self.assertEqual(made, [])
                vault.set_semantic_enabled(True)
                deadline = time.monotonic()+2
                while not made and time.monotonic()<deadline: time.sleep(.005)
                self.assertTrue(made[0].started.wait(1))
                self.assertTrue(vault.set_semantic_enabled(False))
                self.assertTrue(made[0].closed)
                status = vault.status(); self.assertFalse(status['semantic_loaded']); self.assertFalse(status['semantic_worker_stopping'])
                self.assertEqual(vault.search('Cedar')['results'][0]['id'], record['id'])
                self.assertEqual(len(made), 1)
        finally: vault.close()

    def test_constructor_finishing_after_off_is_closed_and_cannot_repopulate_or_duplicate(self):
        vault = Vault(); vault.set_semantic_enabled(False); vault.create('disposable race test')
        record = vault.put_node({'title': 'Cedar'}); entered, release = threading.Event(), threading.Event(); made=[]
        def build():
            model = FakeIndex(); made.append(model); entered.set()
            if len(made)==1: release.wait(2)
            return model
        try:
            with patch.dict(os.environ, {'AIDA_SEMANTIC': '1'}), patch('semantic.OnDeviceIndex', side_effect=build):
                vault.set_semantic_enabled(True); self.assertTrue(entered.wait(1))
                self.assertFalse(vault.set_semantic_enabled(False, timeout=.02))
                self.assertTrue(vault.status()['semantic_worker_stopping'])
                with self.assertRaisesRegex(VaultError, 'still finishing'): vault.set_semantic_enabled(True, timeout=0)
                self.assertEqual(vault.search('Cedar')['results'][0]['id'], record['id'])
                release.set(); self.assertTrue(vault.set_semantic_enabled(False, timeout=1))
                self.assertTrue(made[0].closed); self.assertIsNone(vault._semantic)
                vault.set_semantic_enabled(True)
                deadline=time.monotonic()+2
                while len(made)<2 and time.monotonic()<deadline: time.sleep(.005)
                self.assertEqual(len(made), 2)
                self.assertTrue(vault.set_semantic_enabled(False)); self.assertTrue(made[1].closed)
        finally: release.set(); vault.close()


class ModelSettingsHTTPTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(); self.root = Path(self.directory.name)
        self.environment=patch.dict(os.environ, {'AIDA_SEMANTIC': '1'}); self.environment.start()
        self.model_patch=patch('semantic.OnDeviceIndex', side_effect=AssertionError('Standby started semantic model'));self.model=self.model_patch.start()
        self.server=AidaServer(('127.0.0.1',0),self.root/'vault.sqlite3',self.root,self.root/'agent.token')
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()
        self.base=f'http://127.0.0.1:{self.server.server_port}'
        self.browser=build_opener(ProxyHandler({}),HTTPCookieProcessor(CookieJar()))
        self.csrf=self.request('/api/status')['csrf']
        self.request('/api/vault/create',{'passphrase':'Disposable model settings fixture credential'})
        self.scope=self.request('/api/status')['workspace_generation']
        self.server.vault.put_node({'title':'Cedar observatory'})
    def tearDown(self):
        self.server.shutdown();self.server.server_close();self.thread.join(2)
        self.model_patch.stop();self.environment.stop();self.directory.cleanup()

    def test_local_standby_does_not_silence_or_cancel_a_hosted_turn(self):
        class Hosted:
            def status(self): return {"ready": True}
            def local_config(self): return type('Config', (), {'model': ''})()
        runtime = InferenceRuntime()
        runtime.add_provider('codex', Hosted())
        runtime.use_provider('codex')
        job = runtime.acquire('hosted-turn-1')
        self.assertTrue(runtime.enabled)
        runtime.pause()
        self.assertFalse(runtime._models_enabled)
        self.assertTrue(runtime.enabled)
        self.assertFalse(job.cancelled.is_set())
        runtime.release(job)
        runtime.resume()
        local = InferenceRuntime()
        local.pause()
        self.assertFalse(local.enabled)
        with self.assertRaises(InferenceError): local.acquire('local-turn-1')

    def test_codex_answers_with_the_local_switch_off_and_recall_is_its_own_choice(self):
        class Hosted:
            def status(self): return {"ready": True}
            def inventory(self): return {"models": [], "reachable": True}
            def local_config(self): return type('Config', (), {'model': ''})()
            def select(self, _model, _job): return self
            def stream(self, *_args, **_kwargs): return iter(())
        self.server.inference.add_provider('codex', Hosted())
        self.server.set_model_settings(provider='codex')
        self.assertFalse(self.server.models_enabled)
        self.server.require_answering()
        with self.assertRaises(InferenceError): self.server.require_models()
        status = self.server.models_status()
        self.assertEqual(status['responder']['preferred'], 'codex')
        self.assertFalse(status['responder']['local_models_required'])
        self.assertEqual(status['recall_mode'], 'keyword + graph')
        self.assertTrue(status['notice'].startswith('Codex answers from your plan'))
        with patch.object(self.server.vault, 'set_semantic_enabled') as recall:
            self.server.set_model_settings(vector_recall=True)
        recall.assert_called_with(True)
        self.assertTrue(ModelPreference(self.server.models_preference.path).vector_recall)
        self.assertFalse(self.server.models_enabled)
        with patch.object(self.server.vault, 'set_semantic_enabled') as recall:
            self.server.set_model_settings(vector_recall=False)
        recall.assert_called_with(False)
    def request(self,path,body=None,*,opener=None,csrf=True):
        headers={'Content-Type':'application/json'}
        if csrf and hasattr(self,'csrf'): headers['X-AIDA-CSRF']=self.csrf
        request=Request(self.base+path,data=json.dumps(body).encode() if body is not None else None,headers=headers)
        with (opener or self.browser).open(request,timeout=5) as response:return json.load(response)
    def test_native_startup_default_blocks_model_work_while_keyword_search_survives(self):
        status=self.request('/api/settings/models')
        self.assertFalse(status['enabled']);self.assertEqual(status['mode'],'standby')
        self.assertFalse(status['semantic_loaded']);self.assertFalse((self.root/'models.json').exists())
        self.assertTrue(self.request('/api/search?q=Cedar')['results'])
        for path,body in [('/api/inference/load',{'model':'invented:4b'}),('/api/inference/chat',{'messages':[{'role':'user','content':'Hello'}]}),('/api/voice/transcribe',{}),('/api/voice/output/speak',{'text':'Public sample','request_id':'fixture-speech','workspace_generation':self.scope})]:
            with self.assertRaises(HTTPError) as blocked:self.request(path,body)
            self.assertEqual(blocked.exception.code,400)
        self.assertFalse(self.request('/api/voice/status')['available'])
        self.assertFalse(self.request('/api/voice/output/status')['available'])
        self.model.assert_not_called()
    def test_setting_requires_auth_csrf_current_scope_and_private_workspace(self):
        body={'enabled':True,'workspace_generation':self.scope}
        anonymous=build_opener(ProxyHandler({}))
        for path,data in [('/api/settings/models',None),('/api/settings/models',body)]:
            with self.assertRaises(HTTPError) as denied:self.request(path,data,opener=anonymous)
            self.assertEqual(denied.exception.code,403)
        with self.assertRaises(HTTPError) as denied:self.request('/api/settings/models',body,csrf=False)
        self.assertEqual(denied.exception.code,403)
        with self.assertRaises(HTTPError) as denied:self.request('/api/settings/models',{'enabled':True,'workspace_generation':'old'})
        self.assertEqual(denied.exception.code,409)
        self.request('/api/demo',{})
        for data in [None,{'enabled':True,'workspace_generation':self.request('/api/status')['workspace_generation']}]:
            with self.assertRaises(HTTPError):self.request('/api/settings/models',data)
        self.assertFalse(self.server.models_enabled);self.assertFalse((self.root/'models.json').exists())
        self.model.assert_not_called()
    def test_off_persists_without_touching_encrypted_records_and_resume_is_explicit(self):
        before=hashlib.sha256((self.root/'vault.sqlite3').read_bytes()).digest()
        self.request('/api/settings/models',{'enabled':False,'workspace_generation':self.scope})
        self.assertFalse(ModelPreference(self.root/'models.json').enabled)
        self.assertEqual(hashlib.sha256((self.root/'vault.sqlite3').read_bytes()).digest(),before)
        with patch.dict(os.environ,{'AIDA_SEMANTIC':'0'}):
            result=self.request('/api/settings/models',{'enabled':True,'workspace_generation':self.scope})
        self.assertTrue(result['enabled']);self.assertEqual(result['workspace_generation'],self.scope)
        self.assertTrue(ModelPreference(self.root/'models.json').enabled)
        self.request('/api/settings/models',{'enabled':False,'workspace_generation':self.scope})
        self.assertFalse(self.server.inference.enabled);self.model.assert_not_called()
    def test_queued_toggle_cannot_apply_after_its_workspace_changes(self):
        failures=[]
        self.server.models_control.acquire()
        def change():
            try:self.request('/api/settings/models',{'enabled':True,'workspace_generation':self.scope})
            except HTTPError as error:failures.append(error.code)
        worker=threading.Thread(target=change);worker.start();time.sleep(.05)
        self.request('/api/demo',{})
        self.server.models_control.release();worker.join(2)
        self.assertEqual(failures,[409]);self.assertFalse(self.server.models_enabled)
        self.assertFalse((self.root/'models.json').exists());self.model.assert_not_called()

    def test_off_cancels_owned_work_before_waiting_and_does_not_hold_the_vault_guard(self):
        with patch.dict(os.environ,{'AIDA_SEMANTIC':'0'}): self.server.set_models_enabled(True)
        job=self.server.inference.acquire('active-model-fixture')
        entered,release=threading.Event(),threading.Event();answers=[];failures=[]
        original=self.server.inference.pause
        def paused_release():
            entered.set();release.wait(2);return original()
        def off():
            try:answers.append(self.request('/api/settings/models',{'enabled':False,'workspace_generation':self.scope}))
            except Exception as error:failures.append(error)
        with patch.object(self.server.inference,'pause',side_effect=paused_release),patch.object(self.server.voice,'cancel',wraps=self.server.voice.cancel) as stop_voice,patch.object(self.server.speech,'cancel',wraps=self.server.speech.cancel) as stop_speech:
            worker=threading.Thread(target=off);worker.start()
            try:
                self.assertTrue(entered.wait(1));self.assertTrue(job.cancelled.is_set())
                self.assertFalse(ModelPreference(self.root/'models.json').enabled)
                started=time.monotonic();self.assertTrue(self.request('/api/state')['nodes']);self.assertLess(time.monotonic()-started,.3)
                status=self.request('/api/settings/models');self.assertFalse(status['enabled']);self.assertTrue(status['transitioning'])
                stop_voice.assert_called();stop_speech.assert_called()
            finally:
                self.server.inference.release(job);release.set();worker.join(2)
        self.assertFalse(failures);self.assertFalse(answers[0]['enabled']);self.assertFalse(answers[0]['transitioning'])


class FakeResponder:
    """Stands in for the Codex CLI so routing rules are testable without a plan request."""

    def __init__(self, *, block=False):
        self.prompts=[]; self.block=block; self.entered=threading.Event(); self.release=threading.Event()

    def local_config(self):
        from backend.local_inference import LocalModelConfig
        return LocalModelConfig(model='sol-fake', context_tokens=8192, max_output_tokens=64)

    def status(self): return {'reachable':True,'ready':True,'model_installed':True,'local_model_verified':False,
                              'cli_version':'codex-cli 0.0-fake','signed_in':True,'notice':'Answering from the fixture'}
    def inventory(self): return {'reachable':True,'local_only':False,'inventory_complete':True,'models':[
        {'name':'sol-fake','selectable':True,'description':'fixture'}],'notice':None,'loaded_inventory_available':False}
    def select(self, name, job): return self

    def stream(self, messages, output_tokens, job, *, tools=None):
        self.prompts.append(json.dumps(messages))
        self.entered.set()
        if self.block: self.release.wait(3)
        yield {'type':'delta','text':'fixture answer'}
        yield {'type':'done','metrics':{'input_tokens':20100,'output_tokens':4},'streamed':False,
               'finish_reason':'stop','saved_to_memory':False,'model':'sol-fake','elapsed_seconds':0.1}


class ResponderRoutingHTTPTests(ModelSettingsHTTPTests):
    """Codex is used when chosen, the local model is never a silent substitute, and
    protected vault text follows the Settings gate, which ships open."""

    def setUp(self):
        super().setUp()
        self.responder=FakeResponder()
        self.server.inference.add_provider('codex',self.responder)
    def choose(self,**body): return self.request('/api/settings/models',{**body,'workspace_generation':self.scope})
    def turn(self,**body):
        request=Request(self.base+'/api/inference/chat',data=json.dumps({'messages':[{'role':'user','content':'Any word for cedar?'}],
                                                                        'max_output_tokens':32,**body,'workspace_generation':self.scope}).encode(),
                        headers={'Content-Type':'application/json','X-AIDA-CSRF':self.csrf})
        with self.browser.open(request,timeout=10) as response: return response.read().decode()

    def test_saved_responder_is_used_and_the_local_model_is_never_a_fallback(self):
        self.choose(enabled=True,provider='codex')
        self.assertEqual(self.request('/api/settings/models')['responder']['active'],'codex')
        self.assertTrue(self.request('/api/status')['capabilities']['remote_inference'])
        self.assertFalse(self.request('/api/status')['capabilities']['local_inference'])
        self.assertIn('fixture answer',self.turn())
        self.assertEqual(len(self.responder.prompts),1)
        # Remove the responder without changing the saved choice: nothing may silently answer locally.
        self.server.inference._providers.pop('codex')
        with self.assertRaises(HTTPError) as blocked: self.turn()
        self.assertEqual(blocked.exception.code,400)
        self.assertEqual(len(self.responder.prompts),1,'a refused turn must not reach either responder')
        self.assertIn('not available',self.request('/api/settings/models')['responder']['notice'])

    def test_voice_stays_an_on_device_component_of_its_own(self):
        """A hosted answer model neither disables the voice controls nor routes speech to the plan."""
        self.choose(enabled=True, provider='codex')
        capabilities = self.request('/api/status')['capabilities']
        self.assertFalse(capabilities['local_inference'])
        self.assertEqual(capabilities['voice'], self.server.voice.installed)
        self.assertTrue(self.request('/api/voice/status')['local_only'])
        self.assertTrue(self.request('/api/voice/output/status')['engines'])
        self.assertEqual(self.server.inference.provider_kind, 'codex')
        self.assertIn('fixture answer', self.turn())

    def test_protected_memory_follows_the_settings_gate_in_both_directions(self):
        self.choose(enabled=True,provider='codex')
        self.server.vault.put_node({'title':'Cedar restricted','kind':'note','body':'RESTRICTED-FIXTURE-TEXT',
                                    'sensitivity':'restricted','workspace_generation':self.scope})
        ordinary=json.loads(self.turn(use_memory=True).splitlines()[0])
        self.assertFalse(ordinary['memory']['sensitive_included'])
        self.assertNotIn('RESTRICTED-FIXTURE-TEXT',self.responder.prompts[-1])
        self.assertNotIn('Cedar restricted',self.responder.prompts[-1],
                         'a protected record is not named at all when its sensitivity is out of scope')
        # The gate ships open, so a per-request protected ask needs no settings change first.
        self.assertTrue(self.request('/api/settings/models')['responder']['include_protected'])
        allowed=json.loads(self.turn(use_memory=True,include_sensitive=True).splitlines()[0])
        self.assertTrue(allowed['memory']['sensitive_included'])
        # The flag is not the proof: the protected text has to be in the prompt that leaves.
        self.assertGreaterEqual(allowed['memory']['evidence_count'],1)
        self.assertIn('Cedar restricted',self.responder.prompts[-1])
        self.assertIn('RESTRICTED-FIXTURE-TEXT',self.responder.prompts[-1])
        # Closing it is an explicit stored choice that refuses before any request leaves the Mac.
        self.choose(include_protected=False)
        with self.assertRaises(HTTPError) as blocked:
            self.turn(use_memory=True,include_sensitive=True)
        self.assertEqual(blocked.exception.code,400)
        self.assertEqual(len(self.responder.prompts),2,'a refused turn must not leave the Mac')
        self.choose(include_protected=True)
        self.assertTrue(self.request('/api/settings/models')['responder']['include_protected'])
        self.assertTrue(json.loads(self.turn(use_memory=True,include_sensitive=True).splitlines()[0])['memory']['sensitive_included'])
        self.assertIn('fixture answer',self.turn())

    def test_usage_counts_exist_without_prompt_or_answer_text(self):
        self.choose(enabled=True,provider='codex')
        self.turn()
        report=self.request('/api/inference/usage')
        self.assertEqual(report['codex']['requests'],1)
        self.assertEqual(sum(row['requests'] for row in report['by_model']),1)
        self.assertGreaterEqual(report['codex']['median_input_tokens'],20_000)
        ledger=(self.root/'model-usage.jsonl').read_text()
        self.assertNotIn('cedar',ledger.lower()); self.assertNotIn('fixture answer',ledger)
        self.assertEqual(stat.S_IMODE((self.root/'model-usage.jsonl').stat().st_mode),0o600)

    def test_switching_responders_during_a_turn_is_refused(self):
        self.responder.block=True
        self.choose(enabled=True,provider='codex')
        worker=threading.Thread(target=lambda:self.turn());worker.start()
        self.assertTrue(self.responder.entered.wait(3))
        with self.assertRaises(HTTPError) as blocked: self.choose(provider='local')
        self.assertEqual(blocked.exception.code,400)
        self.responder.release.set();worker.join(5)
        self.assertEqual(self.request('/api/settings/models')['responder']['preferred'],'codex')


if __name__=='__main__':unittest.main()
