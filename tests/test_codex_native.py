"""Native Codex tools with fake child traffic and a disposable native bridge; no model usage."""
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest

from backend.agent_run import AgentRun, MAX_SCREENSHOT_BYTES, native_tool_specs
from backend.codex_harness import CodexTurn
from backend.local_inference import Generation
from backend.tools import ToolPermissions
from tests.test_codex_harness import make_harness, ACCOUNT


class CodexNativeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='aida-codex-native-'))
        self.harness, self.pool = make_harness(self.tmp)
        self.job = Generation('run-native-fixture')
        self.addCleanup(self.job.cancel)
        self.permissions = ToolPermissions(tools_enabled=True, computer_use=True)
        self.native = AgentRun(self.job, 'workspace-1', ('fixture', 'test'), self.permissions,
                               {'computer': 'window-fixture'}, history_path=self.tmp/'history',
                               authorize=self.job.check, apply=lambda fn: fn(),
                               approval_timeout=1, native_timeout=1)
        self.turn = CodexTurn(self.harness, account_id=ACCOUNT, thread_id='native-thread', cwd=self.tmp,
                              prompt='Read the fictional app', job=self.job, scope='workspace-1')
        self.turn.turn_id = 'native-turn'
        self.turn.attach_native(self.native)
        self.emitted, self.replies = [], []
        self.approved = set()
        self.turn._emit = self.emitted.append
        self.addCleanup(self.turn.abandon)

    def wait(self, fn):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            value = fn()
            if value:
                return value
            time.sleep(.01)
        self.fail('Native fixture did not reach the expected state')

    def request(self, tool='computer_inspect', args=None, **over):
        params = {'threadId':'native-thread','turnId':'native-turn','callId':'call-fixture',
                  'tool':tool,'arguments':args or {}}
        params.update(over)
        self.turn.receive('item/tool/call',params,lambda **kw:self.replies.append(kw))

    def approve(self):
        card = self.wait(lambda:next((row for row in reversed(self.emitted) if row.get('type')=='approval' and row['approval_id'] not in self.approved),None))
        self.assertTrue(self.turn.resolve(card['approval_id'],True))
        self.approved.add(card['approval_id'])
        return card

    def complete(self, result):
        self.wait(self.turn.native_summary)
        op = self.turn.take_native()
        self.assertIsNotNone(op)
        self.assertIsNone(self.turn.take_native(), 'A native operation is claimed once')
        self.assertFalse(self.turn.finish_native('other-run',op['operation_id'],result))
        self.assertTrue(self.turn.finish_native(self.job.id,op['operation_id'],result))
        self.assertFalse(self.turn.finish_native(self.job.id,op['operation_id'],result))
        return op

    def test_inspect_approval_native_result_and_next_named_action(self):
        self.request()
        self.assertEqual(self.approve()['tool'],'computer_inspect')
        op=self.complete({'ok':True,'controls':1,'source':'controls','more':False,
                          'text':'Controls:\nc17_1 Button "Send \\"quote\\""',
                          'control_labels':[{'ref':'c17_1','label':'Button "Send \\"quote\\""'}]})
        self.assertEqual(op['target_id'],'window-fixture')
        self.wait(lambda:self.replies)
        response=self.replies[0]['result']
        self.assertTrue(response['success'])
        text=response['contentItems'][0]['text']
        self.assertNotIn('control_labels',text)
        self.assertIn('c17_1',text)
        self.wait(lambda:not self.turn._native_busy)
        self.request('computer_press',{'ref':'c17_1'},callId='press-fixture')
        card=self.approve()
        self.assertIn('quote',card['detail'])
        self.complete({'ok':True,'control':'Send "quote"'})
        self.wait(lambda:len(self.replies)==2)
        self.assertTrue(self.replies[1]['result']['success'])
        self.assertEqual(self.native._window_controls,{})

    def test_write_approval_names_the_field_and_the_text(self):
        # The same consent rule the HTTP routes prove: the card states which control receives text and
        # what that text is, because a ref alone is approval without information.
        self.request(); self.approve()
        self.complete({'ok':True,'controls':1,'source':'controls','more':False,
                       'text':'Controls of Notes:\nc1 TextArea "Note body"',
                       'control_labels':[{'ref':'c1','label':'TextArea "Note body"'}]})
        self.wait(lambda:not self.turn._native_busy)
        self.request('computer_write',{'ref':'c1','text':'two percent milk'},callId='write-fixture')
        card=self.approve()
        self.assertEqual(card['title'],'Type in window field')
        self.assertIn('TextArea "Note body"',card['detail'])
        self.assertIn('\n\ntwo percent milk',card['detail'])
        self.complete({'ok':True,'control':'two percent milk','typed':16})
        self.wait(lambda:len(self.replies)==2)
        self.assertTrue(self.replies[1]['result']['success'])
        # The card's field label is for the human; the model gets the wrapper's result, not a second
        # copy of the approval copy it never saw.
        self.assertNotIn('TextArea',json.dumps(self.replies[1]['result']['contentItems']))

    def test_a_menu_ref_is_pressable_when_the_window_is_withheld(self):
        # The text fallback parses only c-prefixed ids, so a menu bar read is pressable solely through
        # the wrapper's own label list. If that list stops registering, every press of a withheld window
        # fails with "read the window first" and the model cannot recover.
        self.request(); self.approve()
        self.complete({'ok':True,'controls':1,'source':'menus','more':False,
                       'text':'Menus of Preview — the window itself gave AIDA no controls:\nm2 Menu "Export"',
                       'control_labels':[{'ref':'m2','label':'Menu "Export"'}]})
        self.wait(lambda:not self.turn._native_busy)
        self.request('computer_press',{'ref':'m2'},callId='menu-fixture')
        card=self.approve()
        self.assertEqual(card['tool'],'computer_press')
        self.assertIn('Menu "Export"',card['detail'])
        self.complete({'ok':True,'control':'Export'})
        self.wait(lambda:len(self.replies)==2)
        self.assertTrue(self.replies[1]['result']['success'])

    def test_foreign_turn_namespace_or_undeclared_tools_are_not_parked(self):
        for over in [{'threadId':'other'}, {'turnId':'other'}, {'namespace':'other'}, {'tool':'command_run'}]:
            self.request(**over)
        self.assertEqual(len(self.replies),4)
        self.assertTrue(all(not row['result']['success'] for row in self.replies))
        self.assertFalse(self.emitted)
        self.assertIsNone(self.turn.native_summary())

    def test_duplicate_call_cannot_run_twice(self):
        self.request()
        self.request()
        self.wait(lambda:self.replies)
        self.assertFalse(self.replies[0]['result']['success'])
        self.approve()
        self.complete({'ok':True,'controls':0,'text':'No controls','control_labels':[]})
        self.wait(lambda:len(self.replies)==2)
        self.wait(lambda:not self.turn._native_busy)
        self.request()
        self.assertEqual(len(self.replies),3)
        self.assertFalse(self.replies[-1]['result']['success'])
        self.assertEqual(len([row for row in self.emitted if row.get('type')=='approval']),1)

    def test_abandoned_turn_never_claims_or_accepts_native_work(self):
        self.request(); self.approve()
        self.wait(self.turn.native_summary)
        self.turn.abandon()
        self.assertIsNone(self.turn.take_native())
        self.wait(lambda:self.replies)
        self.assertFalse(self.replies[-1]['result']['success'])

    def test_specs_follow_real_scope_and_changing_them_rebuilds_the_thread(self):
        specs=native_tool_specs(self.permissions,{'computer':'window-fixture'})
        self.assertEqual({row['name'] for row in specs}, {'computer_inspect','computer_press','computer_write'})
        self.assertIn('inputSchema',specs[0]);self.assertNotIn('function',specs[0])
        self.assertEqual(native_tool_specs(ToolPermissions(),{'computer':'window-fixture'}),[])
        self.assertEqual(native_tool_specs(self.permissions,{}),[])
        self.harness.use_thread(ACCOUNT,cwd=self.tmp,vault_thread_id='vault-fixture',native_tools=specs)
        params=[params for method,params in self.pool.connection.calls if method=='thread/start']
        self.assertEqual(params[-1]['dynamicTools'],specs)
        self.harness.use_thread(ACCOUNT,cwd=self.tmp,vault_thread_id='vault-fixture',native_tools=specs)
        self.assertEqual(self.pool.connection.methods().count('thread/start'),1)
        self.harness.use_thread(ACCOUNT,cwd=self.tmp,vault_thread_id='vault-fixture',native_tools=[])
        self.assertEqual(self.pool.connection.methods().count('thread/start'),2)
        self.assertNotIn('dynamicTools',[params for method,params in self.pool.connection.calls if method=='thread/start'][-1])

class WindowPictureResultTests(unittest.TestCase):
    """An unreadable or oversized capture must be said out loud, not sent as a broken picture part.

    The valid path is proved end to end over the HTTP routes; these two branches only ever appear when
    macOS hands back something the harness cannot represent, which is exactly when a silent drop would
    leave the model claiming it saw a window.
    """

    def test_unreadable_base64_is_reported_as_no_picture(self):
        message = AgentRun._result_message('computer_screenshot',
                                           {'ok': True, 'image_base64': 'not base64 at all!'}, 4000)
        self.assertNotIn('images', message)
        self.assertEqual(message['content'], 'The shared-window screenshot was not a valid bounded image.')

    def test_an_oversized_capture_is_reported_as_no_picture(self):
        message = AgentRun._result_message('computer_screenshot',
                                           {'ok': True, 'image_base64': 'A' * (2 * MAX_SCREENSHOT_BYTES + 2)}, 4000)
        self.assertNotIn('images', message)
        self.assertEqual(message['content'], 'The shared-window screenshot was not a valid bounded image.')


if __name__=='__main__':
    unittest.main()
