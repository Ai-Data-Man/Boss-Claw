"""猎聘首次沟通的两处现场缺陷（2026-12-18）—— 纯逻辑 + 无头浏览器真实 DOM。

一、引导浮层（19:09）：``<div role="dialog" aria-label="不知道适合什么工作？" data-nick="dora-entry-guide">``
盖住「聊一聊」，点击被拦截 8 秒超时。该卡片挂在 body 下、绝对定位。夹具按真机结构复刻。

二、点中了容器而不是按钮（21:02）：定位脚本把 ``div.apply-box``（宽 384）标记成按钮，真正的按钮是里面靠右的
``a.btn-main``（宽 160），容器中心点是空白，点击「成功」却不开聊天窗口，报「目标会话未就绪」。

三、自动招呼语被误判（点中真按钮后）：新会话一打开猎聘就自动发出用户在 App 里自定的预设招呼语，
与 liepin-im.cjs 按固定模板识别的「平台默认句」不是同一句，会被当成「以前发过的本人消息」而跳过首发。

守住的行为：
1. 按钮被卡片盖住时真实点击确实被拦截；用卡片自己的 ``aria-label="关闭"`` 收起后同一个按钮可以点中，
   「抢先体验」不会被点；收不了就按原错误失败，不删节点；
2. 定位脚本标记的是真正的动作元素，点击落在它身上；上一次的残留标记会被清掉；
3. 全新会话里唯一一条本人消息按平台自动招呼语处理、照常发定制招呼；已有会话、对方已回复、
   文案相同、本人消息多于一条时仍然跳过。
"""
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from platforms import base, liepin  # noqa: E402

# 真机结构（去掉图片与 svg 路径，补上定位样式让它盖住按钮）；关闭按钮由页面脚本移除卡片，等价于线上的卸载
GUIDE = (
    '<div class="_40108U0KK0" role="dialog" aria-label="不知道适合什么工作？" data-nick="dora-entry-guide" '
    'style="position:absolute;top:70px;left:646px;width:400px;height:160px;z-index:10;background:#fff">'
    '<p class="_40108Uiv_F">职伴·AI求职</p><span class="_40108uk_hT">限时免费</span>'
    '<p class="_40108ofmwI">不知道适合什么工作？</p><p class="_40108rBk37">Dora帮你找方向、选岗位、优化简历</p>'
    '<button type="button" class="_40108r_YOO" data-nick="dora-guide-experience" onclick="window.__doraClicks += 1">'
    '<span class="_40108F9a3U">抢先体验</span></button>'
    '<button type="button" class="_40108J7ajc" aria-label="关闭" '
    'onclick="this.closest(\'[data-nick=&quot;dora-entry-guide&quot]\').remove()"></button>'
    '</div>'
)
CHAT = ('<div class="apply-box" id="chat" style="position:absolute;top:120px;left:700px;width:120px;height:40px" '
        'onclick="window.__chatClicks += 1">聊一聊</div>')


def fixture(dialog=GUIDE):
    return f"<script>window.__chatClicks = 0; window.__doraClicks = 0;</script>{CHAT}{dialog}"


# ---------------------------------------------------------------- 纯逻辑：骨架点按钮的顺序
class _FakePage:
    def __init__(self, dismissable):
        self.blocked = True
        self.dismissable = dismissable
        self.dismiss_calls = 0
        self.clicks = 0


class _FakeButton:
    def __init__(self, page, appear_late=False):
        self.page, self.appear_late = page, appear_late

    def click(self, timeout=None):
        if self.appear_late:
            self.page.blocked, self.appear_late = True, False   # 浮层恰好在点击前出现
        if self.page.blocked:
            raise RuntimeError('Locator.click: Timeout 8000ms exceeded ... intercepts pointer events')
        self.page.clicks += 1


class _Collector(base.CollectorBase):
    platform, label = 'liepin', '猎聘'

    def __init__(self, page):
        super().__init__()
        self.page = page

    def dismiss_overlays(self, page):
        page.dismiss_calls += 1
        if page.dismissable and page.blocked:
            page.blocked = False
            return True
        return False


class ClickActionButtonTest(unittest.TestCase):
    def setUp(self):
        self._sleep = patch.object(base, 'human_sleep', lambda *a, **k: None)
        self._sleep.start()

    def tearDown(self):
        self._sleep.stop()

    def test_overlay_present_is_dismissed_before_the_click(self):
        page = _FakePage(dismissable=True)
        clicked, error = _Collector(page)._click_action_button(page, _FakeButton(page))
        self.assertEqual((clicked, error, page.clicks), (True, '', 1))

    def test_overlay_appearing_right_before_the_click_triggers_one_retry(self):
        page = _FakePage(dismissable=True)
        page.blocked = False
        clicked, error = _Collector(page)._click_action_button(page, _FakeButton(page, appear_late=True))
        self.assertEqual((clicked, error, page.clicks, page.dismiss_calls), (True, '', 1, 2))

    def test_undismissable_overlay_fails_with_the_original_error(self):
        page = _FakePage(dismissable=False)
        clicked, error = _Collector(page)._click_action_button(page, _FakeButton(page))
        self.assertEqual((clicked, page.clicks), (False, 0))
        self.assertIn('intercepts pointer events', str(error))

    def test_clean_page_clicks_once(self):
        page = _FakePage(dismissable=False)
        page.blocked = False
        clicked, error = _Collector(page)._click_action_button(page, _FakeButton(page))
        self.assertEqual((clicked, page.clicks), (True, 1))


# ---------------------------------------------------------------- 真实 DOM：复现拦截 → 收起 → 可点
class GuideDialogDomTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        options = {'headless': True}
        executable = os.environ.get('BOSSCLAW_TEST_BROWSER')
        if executable:
            options['executable_path'] = executable
        cls.browser = getattr(cls.playwright, os.environ.get('BOSSCLAW_TEST_ENGINE', 'firefox')).launch(**options)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()

    def setUp(self):
        self.context = self.browser.new_context(viewport={'width': 1280, 'height': 900})
        self.context.route('**/*', lambda route: route.abort())
        self.page = self.context.new_page()
        self.addCleanup(self.context.close)

    def load(self, html):
        self.page.set_content('<!doctype html><meta charset="utf-8">' + html)

    def _counts(self):
        return self.page.evaluate('() => [window.__chatClicks, window.__doraClicks]')

    def test_guide_dialog_blocks_the_click_until_its_own_close_button_is_used(self):
        self.load(fixture())
        state, btn = liepin._COLLECTOR.find_action_button(self.page)
        self.assertEqual(state, 'ready')
        with self.assertRaises(Exception) as caught:          # 复现现场：被浮层拦截
            btn.click(timeout=1200)
        self.assertIn('intercepts pointer events', str(caught.exception))
        self.assertEqual(self._counts(), [0, 0])
        self.assertTrue(liepin._COLLECTOR.dismiss_overlays(self.page))
        self.assertEqual(self.page.evaluate('() => document.querySelectorAll(\'[data-nick="dora-entry-guide"]\').length'), 0)
        btn.click(timeout=1200)
        self.assertEqual(self._counts(), [1, 0], '只点中「聊一聊」，「抢先体验」不能被点')

    def test_skeleton_click_dismisses_first(self):
        self.load(fixture())
        state, btn = liepin._COLLECTOR.find_action_button(self.page)
        clicked, error = liepin._COLLECTOR._click_action_button(self.page, btn, timeout_ms=1200)
        self.assertTrue(clicked, str(error))
        self.assertEqual(self._counts(), [1, 0])

    def test_dialog_without_close_button_is_left_alone(self):
        self.load(fixture(GUIDE.replace(' aria-label="关闭"', '')))
        self.assertFalse(liepin._COLLECTOR.dismiss_overlays(self.page))
        self.assertEqual(self.page.evaluate('() => document.querySelectorAll(\'[data-nick="dora-entry-guide"]\').length'), 1,
                         '结构变了不删节点')
        state, btn = liepin._COLLECTOR.find_action_button(self.page)
        clicked, error = liepin._COLLECTOR._click_action_button(self.page, btn, timeout_ms=1200)
        self.assertEqual((clicked, self._counts()), (False, [0, 0]))
        self.assertIn('intercepts pointer events', str(error))

    def test_no_dialog_means_nothing_to_dismiss(self):
        self.load(fixture(dialog=''))
        self.assertFalse(liepin._COLLECTOR.dismiss_overlays(self.page))
        state, btn = liepin._COLLECTOR.find_action_button(self.page)
        clicked, error = liepin._COLLECTOR._click_action_button(self.page, btn, timeout_ms=1200)
        self.assertEqual((clicked, self._counts()), (True, [1, 0]))

    # ---- 按钮定位：标记真正的动作元素，而不是包着它的容器（2026-12-18 21:02 现场）----
    APPLY_BOX = (
        '<section style="position:relative;width:1200px;height:320px">'
        '<div class="job-apply-operate"><div id="box" class="apply-box" '
        'style="position:absolute;left:808px;top:101px;width:384px;height:44px">'
        '<a id="main" class="btn-main" data-selector="chat-chat" href="javascript:void(0)" '
        'style="position:absolute;right:0;top:0;width:160px;height:44px" '
        'onclick="window.__btnClicks += 1; return false">聊一聊</a></div></div>'
        '<section class="recruiter-container"><a id="side" class="btn-chat" href="javascript:void(0)" '
        'style="position:absolute;left:680px;top:259px;width:80px;height:40px" '
        'onclick="window.__btnClicks += 100; return false">聊一聊</a></section></section>'
        '<script>window.__btnClicks = 0;</script>'
    )

    def test_finder_marks_the_real_button_not_its_container(self):
        self.load(self.APPLY_BOX)
        state, btn = liepin._COLLECTOR.find_action_button(self.page)
        self.assertEqual(state, 'ready')
        self.assertEqual(btn.evaluate('el => el.id'), 'main', '容器中心点是空白，点它等于没点')
        clicked, error = liepin._COLLECTOR._click_action_button(self.page, btn, timeout_ms=2000)
        self.assertTrue(clicked, str(error))
        self.assertEqual(self.page.evaluate('() => window.__btnClicks'), 1)

    def test_finder_clears_a_stale_marker_from_an_earlier_attempt(self):
        self.load(self.APPLY_BOX)
        self.page.evaluate("() => document.getElementById('box').setAttribute('data-liepin-chat-btn', '1')")
        state, btn = liepin._COLLECTOR.find_action_button(self.page)
        self.assertEqual(state, 'ready')
        self.assertEqual(self.page.evaluate('() => [...document.querySelectorAll(\'[data-liepin-chat-btn]\')].map(el => el.id)'), ['main'])


# ---------------------------------------------------------------- 纯逻辑：自动招呼语与跳过判定
class AutoGreetingDecisionTest(unittest.TestCase):
    """全新会话里那唯一一条本人消息是猎聘自动发出的 App 预设招呼语（用户自定文案，按内容认不出）。"""

    def test_fresh_chat_with_one_own_message_is_the_auto_greeting(self):
        target = {'outgoing': 1, 'defaultOutgoing': 0, 'nonDefaultOutgoing': 1, 'incoming': 0, 'matching': 0}
        self.assertTrue(liepin.is_platform_auto_greeting(target, fresh=True))
        self.assertEqual(liepin.liepin_skip_reason(target, fresh=True), '')
        self.assertFalse(liepin.liepin_real_traffic_appeared(target, fresh=True))

    def test_existing_conversation_with_own_messages_is_skipped(self):
        target = {'outgoing': 1, 'nonDefaultOutgoing': 1, 'incoming': 0, 'matching': 0}
        self.assertFalse(liepin.is_platform_auto_greeting(target, fresh=False))
        self.assertIn('平台默认句以外', liepin.liepin_skip_reason(target, fresh=False))
        self.assertTrue(liepin.liepin_real_traffic_appeared(target, fresh=False))

    def test_fresh_chat_with_more_than_one_own_message_is_not_excused(self):
        target = {'outgoing': 2, 'nonDefaultOutgoing': 2, 'incoming': 0, 'matching': 0}
        self.assertIn('平台默认句以外', liepin.liepin_skip_reason(target, fresh=True))

    def test_reply_or_identical_text_still_skips_first(self):
        greeted = {'outgoing': 1, 'nonDefaultOutgoing': 1, 'incoming': 1, 'matching': 0}
        self.assertIn('招聘方回复', liepin.liepin_skip_reason(greeted, fresh=True))
        same = {'outgoing': 1, 'nonDefaultOutgoing': 1, 'incoming': 0, 'matching': 1}
        self.assertIn('相同', liepin.liepin_skip_reason(same, fresh=True))

    def test_fresh_chat_without_any_message_proceeds(self):
        target = {'outgoing': 0, 'nonDefaultOutgoing': 0, 'incoming': 0, 'matching': 0}
        self.assertEqual(liepin.liepin_skip_reason(target, fresh=True), '')

    def test_only_the_plain_chat_label_counts_as_fresh(self):
        fresh = liepin.FRESH_CHAT_LABEL_RE
        self.assertTrue(fresh.match('聊一聊') and fresh.match('聊 一 聊'))
        self.assertFalse(fresh.match('继续沟通') or fresh.match('继续聊') or fresh.match(''))

    def test_recruiter_message_hands_over_with_its_text_instead_of_plain_skip(self):
        target = {'outgoing': 0, 'nonDefaultOutgoing': 0, 'incoming': 1, 'matching': 0,
                  'lastIncoming': '你好，看了你的简历，方便聊聊吗？'}
        result = liepin.liepin_skip_result(target, fresh=False)
        self.assertEqual((result['code'], result['needsReply'], result['hasHrMessage'], result['sent']), (700, True, True, False))
        self.assertEqual(result['hrLastMessage'], '你好，看了你的简历，方便聊聊吗？')
        self.assertNotIn('alreadyChatted', result)

    def test_own_earlier_message_is_still_a_plain_already_chatted_skip(self):
        target = {'outgoing': 1, 'nonDefaultOutgoing': 1, 'incoming': 0, 'matching': 0}
        result = liepin.liepin_skip_result(target, fresh=False)
        self.assertEqual((result['code'], result['alreadyChatted'], result['sent']), (701, True, False))
        self.assertNotIn('needsReply', result)

    def test_sendable_target_returns_none(self):
        self.assertIsNone(liepin.liepin_skip_result({'outgoing': 1, 'nonDefaultOutgoing': 1, 'incoming': 0, 'matching': 0}, fresh=True))
        self.assertIsNone(liepin.liepin_skip_result({'outgoing': 0, 'incoming': 0, 'matching': 0}, fresh=True))

    def test_recruiter_text_is_capped(self):
        target = {'outgoing': 0, 'incoming': 1, 'matching': 0, 'lastIncoming': '长' * 500}
        self.assertEqual(len(liepin.liepin_skip_result(target, fresh=False)['hrLastMessage']), 200)


if __name__ == '__main__':
    unittest.main()
