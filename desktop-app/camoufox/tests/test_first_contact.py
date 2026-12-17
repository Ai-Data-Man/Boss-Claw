"""一键投递（显式 first-contact）离线回归。

Run from the repository root:
    python -m unittest discover -s desktop-app/camoufox/tests -v

Two layers, no network and no real account:
  * pure-Python decision/confirmation logic with stub pages (fast, no browser);
  * real-DOM checks against fixtures/start-chat-dialog.html in headless browser,
    proving the first-contact dialog is recognised only when it is unambiguous.
"""
import importlib
import unittest
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

from playwright.sync_api import sync_playwright


HERE = Path(__file__).resolve().parent
START_DIALOG = (HERE / "fixtures" / "start-chat-dialog.html").read_text(encoding="utf-8")
GREETING = "您好，我对该岗位很感兴趣，希望进一步了解职位要求。"

_IMPORT_HOME = tempfile.TemporaryDirectory(prefix="bossclaw-first-contact-")
sys.path.insert(0, str(HERE.parent))
with patch.object(Path, "home", return_value=Path(_IMPORT_HOME.name)):
    server = importlib.import_module("camoufox_server")


class FakeKeyboard:
    def __init__(self):
        self.presses = []

    def press(self, key):
        self.presses.append(key)


class FakePage:
    """Just enough surface for _send_chat_text: no DOM, no network."""

    def __init__(self, url="https://www.zhipin.com/job_detail/offline-job.html"):
        self.url = url
        self.keyboard = FakeKeyboard()
        self.enabled = True

    def evaluate(self, *_a, **_k):
        return None


class FakeInput:
    def __init__(self):
        self.clicks = 0

    def click(self, **_k):
        self.clicks += 1

    def is_visible(self, **_k):
        return True


class BrokenButton:
    def click(self, **_k):
        raise RuntimeError("synthetic click transport failure")


def clock(values, tail=1000.0):
    """Deterministic clock: yields values in order, then jumps past any deadline."""
    seq = iter(values)
    return lambda: next(seq, tail)


class FirstContactDecisionTest(unittest.TestCase):
    def test_unreadable_history_is_failed_not_empty_conversation(self):
        result = server._first_contact_decision(
            {"readable": False, "count": 0, "self_count": 0})
        self.assertEqual(result["outcome"], "failed")
        self.assertFalse(result["sent"])
        self.assertFalse(result["retryable"])

    def test_own_message_history_is_already_contacted(self):
        result = server._first_contact_decision(
            {"readable": True, "count": 0, "self_count": 1})
        self.assertEqual(result["outcome"], "already_contacted")
        self.assertFalse(result["sent"])
        self.assertFalse(result["retryable"])

    def test_real_hr_message_needs_manual_reply(self):
        result = server._first_contact_decision(
            {"readable": True, "count": 1, "self_count": 0, "needs_reply": True, "last": "在吗"})
        self.assertEqual(result["outcome"], "manual_reply")
        self.assertFalse(result["sent"])
        self.assertEqual(result["hrLastMessage"], "在吗")

    def test_hr_reply_after_own_greeting_needs_manual_reply(self):
        result = server._first_contact_decision(
            {"readable": True, "count": 1, "self_count": 1, "needs_reply": True, "last": "在吗"})
        self.assertEqual(result["outcome"], "manual_reply")
        self.assertFalse(result["sent"])

    def test_hr_message_without_pending_flag_still_goes_manual(self):
        result = server._first_contact_decision(
            {"readable": True, "count": 1, "self_count": 1, "needs_reply": False, "last": "收到"})
        self.assertEqual(result["outcome"], "already_contacted")

    def test_system_notice_only_conversation_allows_first_contact(self):
        self.assertIsNone(server._first_contact_decision(
            {"readable": True, "form": "panel", "count": 0, "self_count": 0}))

    def test_dialog_form_new_conversation_allows_first_contact(self):
        self.assertIsNone(server._first_contact_decision(
            {"readable": True, "form": "dialog", "new_conversation": True,
             "count": 0, "self_count": 0}))


class BubbleConfirmationTest(unittest.TestCase):
    def test_only_full_text_equal_and_new_fingerprint_counts(self):
        before = {"item-myself|旧消息|10|20"}
        now = {"item-myself|旧消息|10|20",
               "item-myself|" + GREETING + "|10|40"}
        self.assertEqual(server._match_new_bubble(now, before, GREETING),
                         ["item-myself|" + GREETING + "|10|40"])

    def test_substring_bubble_is_rejected(self):
        before = set()
        now = {"item-myself|前缀" + GREETING + "后缀补充|10|40"}
        self.assertEqual(server._match_new_bubble(now, before, GREETING), [])

    def test_history_reflow_of_same_text_is_not_new(self):
        before = {"item-myself|" + GREETING + "|10|20"}
        now = {"item-myself|" + GREETING + "|8|24"}
        self.assertEqual(server._match_new_bubble(now, before, GREETING), [])

    def test_confirm_requires_three_stable_polls(self):
        page = FakePage()
        new = {"item-myself|" + GREETING + "|10|40"}
        # time: 0 = started，随后三帧同指纹 → 第 3 帧才确认。
        with patch.object(server, "_outgoing_message_fingerprints", side_effect=[new, new, new]), \
                patch.object(server.time, "time", side_effect=[0, 3.0, 3.0, 3.1, 3.1, 3.2, 3.2]), \
                patch.object(server.time, "sleep"):
            self.assertTrue(server._greeting_new_fps(page, GREETING, set(), timeout_ms=10000))

    def test_confirm_rejects_flickering_bubble(self):
        page = FakePage()
        new = {"item-myself|" + GREETING + "|10|40"}
        # 指纹时有时无：连续 3 帧稳定永远不成立 → 不确认。
        with patch.object(server, "_outgoing_message_fingerprints",
                          side_effect=[new, set(), new, set(), new, set(), new, set()]), \
                patch.object(server.time, "time",
                             side_effect=[0, 3.0, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 11.0]), \
                patch.object(server.time, "sleep"):
            self.assertFalse(server._greeting_new_fps(page, GREETING, set(), timeout_ms=10000))

    def test_confirm_rejects_partial_text(self):
        page = FakePage()
        partial = GREETING[:-4]
        with patch.object(server, "_outgoing_message_fingerprints",
                          return_value={"item-myself|" + partial + "|10|40"}), \
                patch.object(server.time, "time", side_effect=[0, 3, 3.1, 3.2, 3.3]), \
                patch.object(server.time, "sleep"):
            self.assertFalse(server._greeting_new_fps(page, GREETING, set(), timeout_ms=10))


class SendAttemptSafetyTest(unittest.TestCase):
    """_send_chat_text 共用：点击异常后不得自动补发第二次。"""

    def setUp(self):
        self.page = FakePage()
        self.input = FakeInput()
        common = [
            patch.object(server, "_risk_text_hit", return_value=""),
            patch.object(server, "_find_chat_input", return_value=self.input),
            patch.object(server, "_chat_header_identity",
                         return_value={"recruiter": "测试HR甲", "company": ""}),
            patch.object(server, "_chat_form", return_value="panel"),
            patch.object(server, "_outgoing_message_fingerprints", return_value=set()),
            patch.object(server, "_chat_target_error", return_value=None),
            patch.object(server, "_input_text", return_value=GREETING),
            patch.object(server, "type_greeting_human"),
            patch.object(server, "human_sleep"),
        ]
        for p in common:
            p.start()
            self.addCleanup(p.stop)

    def test_click_exception_never_presses_enter(self):
        with patch.object(server, "_find_send_button", return_value=(BrokenButton(), "send")), \
                patch.object(server, "_confirm_message", return_value=False):
            result = server._send_chat_text(self.page, GREETING, {"recruiterName": "测试HR甲"})
        self.assertFalse(result["ok"])
        self.assertTrue(result["attempted"])
        self.assertTrue(result["needsReview"])
        self.assertNotIn("Enter", self.page.keyboard.presses)

    def test_unconfirmed_bubble_reports_needs_review(self):
        with patch.object(server, "_find_send_button", return_value=(None, None)), \
                patch.object(server, "_confirm_message", return_value=False):
            result = server._send_chat_text(self.page, GREETING, {"recruiterName": "测试HR甲"})
        self.assertEqual(result["code"], 501)
        self.assertTrue(result["needsReview"])
        self.assertTrue(result["attempted"])
        # 只有找不到发送按钮时的那一次回车，没有第二次自动重发。
        self.assertEqual(self.page.keyboard.presses.count("Enter"), 1)

    def test_missing_input_is_unattempted_failure(self):
        with patch.object(server, "_find_chat_input", return_value=None):
            result = server._send_chat_text(self.page, GREETING, {"recruiterName": "测试HR甲"})
        self.assertFalse(result["attempted"])
        self.assertEqual(result["code"], 500)

    def test_risk_guard_is_unattempted_failure(self):
        with patch.object(server, "_risk_text_hit", return_value="安全验证"):
            result = server._send_chat_text(self.page, GREETING, {"recruiterName": "测试HR甲"})
        self.assertEqual(result["code"], 35)
        self.assertFalse(result["attempted"])
        self.assertEqual(self.page.keyboard.presses, [])


class FirstContactResultShapeTest(unittest.TestCase):
    def test_sent_requires_text_confirmation(self):
        out = server._first_contact_result(
            {"ok": True, "sent": True, "outcome": "sent", "textConfirmed": True, "code": 0})
        self.assertEqual(out["outcome"], "sent")
        self.assertTrue(out["ok"])
        self.assertTrue(out["textConfirmed"])

    def test_unconfirmed_sent_flag_cannot_create_confirmation(self):
        out = server._first_contact_result({"ok": True, "sent": True, "outcome": "sent"})
        self.assertEqual(out["outcome"], "needs_review")
        self.assertFalse(out["sent"])
        self.assertFalse(out.get("textConfirmed", False))

    def test_attachment_warning_keeps_sent(self):
        out = server._first_contact_result(
            {"ok": True, "sent": True, "outcome": "sent", "textConfirmed": True,
             "attachmentWarnings": ["在线简历未发送成功"]})
        self.assertEqual(out["outcome"], "sent")
        self.assertTrue(out["textConfirmed"])
        self.assertEqual(out["attachmentWarnings"], ["在线简历未发送成功"])

    def test_needs_review_is_not_sent_and_not_retryable(self):
        out = server._first_contact_result(
            {"ok": False, "code": 501, "sent": False, "outcome": "needs_review",
             "needsReview": True, "retryable": False})
        self.assertEqual(out["outcome"], "needs_review")
        self.assertFalse(out["sent"])
        self.assertTrue(out["needsReview"])
        self.assertFalse(out["retryable"])

    def test_already_contacted_is_never_sent(self):
        out = server._first_contact_result(
            {"ok": False, "code": 701, "sent": False, "outcome": "already_contacted"})
        self.assertFalse(out["sent"])
        self.assertFalse(out["ok"])

    def test_external_is_distinct_outcome(self):
        out = server._first_contact_result({"ok": False, "code": 600, "external": True, "sent": False})
        self.assertEqual(out["outcome"], "external")
        self.assertFalse(out["sent"])


class AttachmentStageTest(unittest.TestCase):
    def _run(self, delay, upload_result=None, target_error=None, input_present=True):
        page = FakePage()
        with patch.object(server, "human_sleep") as sleep, \
                patch.object(server, "_find_chat_input", return_value=(FakeInput() if input_present else None)), \
                patch.object(server, "_chat_header_identity", return_value={"recruiter": "测试HR甲", "company": ""}), \
                patch.object(server, "_chat_target_error", return_value=target_error), \
                patch.object(server, "_upload_resume_images", return_value=upload_result or {"ok": True}):
            warnings = server._first_contact_attachments(
                page, {"recruiterName": "测试HR甲"}, True, False,
                [{"name": "a.png", "data": "data:image/png;base64,AA=="}], delay)
        return warnings, sleep

    def test_zero_delay_does_not_wait(self):
        warnings, sleep = self._run(0)
        self.assertEqual(warnings, [])
        sleep.assert_not_called()

    def test_positive_delay_is_honoured(self):
        warnings, sleep = self._run(2.5)
        self.assertEqual(warnings, [])
        self.assertEqual(sleep.call_count, 1)
        self.assertEqual(sleep.call_args[0][0], 2.5)

    def test_upload_failure_becomes_visible_warning(self):
        warnings, _ = self._run(0, upload_result={"ok": False, "error": "注入失败"})
        self.assertTrue(warnings)
        self.assertIn("注入失败", warnings[0])

    def test_identity_change_blocks_attachments(self):
        warnings, _ = self._run(0, target_error={"ok": False, "code": 602, "message": "目标冲突"})
        self.assertEqual(warnings, ["目标冲突"])


class FirstContactExceptionTest(unittest.TestCase):
    def test_prepare_exception_is_failed_and_retryable(self):
        with patch.object(server, '_chat_flow', side_effect=RuntimeError('offline preparation failed')):
            result = server.first_contact_greeting('offline', GREETING, expected={'recruiterName': '测试 HR 甲'})
        self.assertEqual(result['outcome'], 'failed')
        self.assertFalse(result['sent'])
        self.assertTrue(result['retryable'])

    def test_exception_after_send_attempt_is_review_not_plain_failure(self):
        def broken_flow(*_args, **kwargs):
            kwargs['attempt_state']['attempted'] = True
            raise RuntimeError('offline response interrupted')
        with patch.object(server, '_chat_flow', side_effect=broken_flow):
            result = server.first_contact_greeting('offline', GREETING, expected={'recruiterName': '测试 HR 甲'})
        self.assertEqual(result['outcome'], 'needs_review')
        self.assertFalse(result['sent'])
        self.assertFalse(result['retryable'])

    def test_cleanup_exception_cannot_erase_confirmed_text(self):
        def broken_flow(*_args, **kwargs):
            kwargs['attempt_state'].update(attempted=True, textConfirmed=True)
            raise RuntimeError('offline cleanup failed')
        with patch.object(server, '_chat_flow', side_effect=broken_flow):
            result = server.first_contact_greeting('offline', GREETING, expected={'recruiterName': '测试 HR 甲'})
        self.assertEqual(result['outcome'], 'sent')
        self.assertTrue(result['textConfirmed'])
        self.assertTrue(result['attachmentWarnings'])


class FirstContactRouteTest(unittest.TestCase):
    def test_send_route_calls_only_first_contact_and_preserves_zero_delay(self):
        from types import SimpleNamespace
        handler = server.CamoufoxHandler.__new__(server.CamoufoxHandler)
        handler.path = '/send?token=offline-test'
        handler.server = SimpleNamespace(token='offline-test')
        handler._read_body = lambda: {
            'platform': 'boss', 'jobId': 'offline-job', 'greeting': GREETING,
            'recruiterName': '测试 HR 甲', 'company': '示例科技', 'jobTitle': '工程师',
            'sendResumeImage': True, 'sendOnlineResume': True,
            'resumeImages': [{'name': 'fixture.png', 'data': 'offline'}], 'attachmentDelaySeconds': 0,
        }
        responses = []
        handler._send = lambda status, body: responses.append((status, body))
        with patch.object(server, '_token_ok', return_value=True), \
                patch.object(server, 'first_contact_greeting', return_value={
                    'ok': True, 'sent': True, 'outcome': 'sent', 'textConfirmed': True}) as first_contact, \
                patch.object(server, 'chat_greeting') as chat, \
                patch.object(server, 'send_greeting') as legacy:
            handler.do_POST()
        first_contact.assert_called_once()
        chat.assert_not_called()
        legacy.assert_not_called()
        kwargs = first_contact.call_args.kwargs
        self.assertEqual(kwargs['expected']['recruiterName'], '测试 HR 甲')
        self.assertTrue(kwargs['send_resume_image'])
        self.assertTrue(kwargs['send_online_resume'])
        self.assertEqual(kwargs['attachment_delay_seconds'], 0)
        self.assertEqual(len(kwargs['resume_images']), 1)
        self.assertEqual(responses[0][1]['outcome'], 'sent')


class ChatUrlTest(unittest.TestCase):
    def test_real_boss_chat_urls_are_recognised(self):
        for url in ("https://app.zhipin.com/web/geek/chat",
                    "https://app.zhipin.com/web/geek/chat#/geek/chat",
                    "https://www.zhipin.com/web/geek/chat/?ka=header",
                    "https://www.zhipin.com/#/geek/chat"):
            with self.subTest(url=url):
                self.assertTrue(server._is_chat_url(url))

    def test_non_chat_pages_are_rejected(self):
        for url in ("https://www.zhipin.com/job_detail/abc.html",
                    "https://www.zhipin.com/web/geek/job?query=Python",
                    "https://example.com/web/geek/chat", ""):
            with self.subTest(url=url):
                self.assertFalse(server._is_chat_url(url))


class StartChatDialogDomTest(unittest.TestCase):
    """真实 DOM fixture：弹窗形态的唯一性与身份解析。"""

    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        import os
        options = {"headless": True}
        executable = os.environ.get("BOSSCLAW_TEST_BROWSER")
        if executable:
            options["executable_path"] = executable
        cls.browser = getattr(cls.playwright, os.environ.get("BOSSCLAW_TEST_ENGINE", "firefox")).launch(**options)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        _IMPORT_HOME.cleanup()

    def setUp(self):
        self.context = self.browser.new_context(viewport={"width": 1280, "height": 900})
        self.context.route("**/*", lambda route: route.abort())
        self.page = self.context.new_page()
        self.addCleanup(self.context.close)

    def load(self, body):
        self.page.set_content("<!doctype html><meta charset='utf-8'>" + body)

    def test_dialog_editor_and_identity_from_limited_title(self):
        self.load(START_DIALOG)
        loc = server._find_chat_input(self.page)
        self.assertIsNotNone(loc)
        self.assertEqual(loc.get_attribute("id"), "chat-input")
        self.assertEqual(server._chat_header_identity(self.page, require_marked=True),
                         {"recruiter": "测试 HR 甲", "company": ""})
        self.assertEqual(server._chat_form(self.page), "dialog")

    def test_dialog_history_is_known_new_conversation_not_read_failure(self):
        self.load(START_DIALOG)
        ctx = server._read_hr_friend_context(self.page)
        self.assertTrue(ctx["readable"])
        self.assertEqual(ctx["form"], "dialog")
        self.assertTrue(ctx["new_conversation"])
        self.assertEqual(ctx["count"], 0)
        self.assertEqual(ctx["self_count"], 0)

    def test_unparsable_title_fails_closed(self):
        self.load(START_DIALOG.replace("与 测试 HR 甲 沟通", "沟通窗口"))
        self.assertIsNone(server._find_chat_input(self.page))
        self.assertEqual(server._chat_header_identity(self.page), {})

    def test_two_visible_dialogs_are_ambiguous(self):
        second = START_DIALOG.split('<div class="startchat-content"', 1)[1]
        self.load(START_DIALOG + '<div class="startchat-content" id="second-panel"' + second)
        self.assertIsNone(server._find_chat_input(self.page))

    def test_two_editors_in_dialog_are_ambiguous(self):
        self.load(START_DIALOG.replace(
            '<div class="send-message" id="image-send"',
            '<div contenteditable="true" class="chat-editor-secondary" aria-label="输入消息"></div>'
            '<div class="send-message" id="image-send"'))
        self.assertIsNone(server._find_chat_input(self.page))

    def test_panel_without_dialog_class_still_requires_header_and_messages(self):
        self.load('<div class="startchat-dialog-wrap"><div id="chat-input" contenteditable="true" '
                  'aria-label="输入消息"></div></div>')
        self.assertIsNone(server._find_chat_input(self.page))

    def test_dialog_confirmation_rejects_clear_only(self):
        self.load(START_DIALOG)
        self.assertIsNotNone(server._find_chat_input(self.page))
        with patch.object(server, "_find_chat_input", return_value=None), \
                patch.object(server.time, "sleep"):
            self.assertFalse(server._confirm_dialog_greeting(
                self.page, GREETING, {"recruiterName": "测试 HR 甲"}, timeout_ms=1))


if __name__ == "__main__":
    unittest.main()
