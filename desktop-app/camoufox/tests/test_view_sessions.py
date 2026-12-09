"""查看会话（view_sessions）——纯离线，FakePage/FakeCM 仿 open_browser 上下文。

守住的事实（2026-12-10 reopen，用户报「查看详情只生效一次后变成默认浏览器」）：
/view 原实现阻塞至关窗 + 渲染层 global 锁 → 第二次查看被当重复操作拒绝。
会话与请求分离后必须保持：
  · open 打开/复用页即返回（不等关窗）；
  · 同 URL 复用已有活页（bring_to_front），不同 URL 新开页互不阻塞；
  · 用户关窗由 close 事件清理引用，下次打开重建；
  · teardown 释放上下文（logout/clear/退出统一收口）。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import view_sessions as vs  # noqa: E402


class FakePage:
    def __init__(self, ctx, url='about:blank'):
        self.context = ctx
        self.url = url
        self._closed = False
        self._once_close = None
        self.front_calls = 0
        self.goto_calls = []
        self.goto_error = None

    def once(self, ev, cb):
        if ev == 'close':
            self._once_close = cb

    def is_closed(self):
        return self._closed

    def bring_to_front(self):
        self.front_calls += 1

    def goto(self, url, **kw):
        self.goto_calls.append(url)
        if self.goto_error:
            raise self.goto_error
        self.url = url

    def fire_close(self):
        self._closed = True
        if self._once_close:
            self._once_close()


class FakeContext:
    def __init__(self):
        self.pages = []

    def new_page(self):
        p = FakePage(self)
        self.pages.append(p)
        return p


class FakeCM:
    """仿 open_browser() 返回的上下文管理器：__enter__ 出锚点页（幂等），__exit__ 全部判关。"""

    def __init__(self):
        self.ctx = FakeContext()
        self.exited = False
        self.anchor = None

    def __enter__(self):
        if self.anchor is None:
            self.anchor = FakePage(self.ctx)
            self.ctx.pages.append(self.anchor)
        return self.anchor

    def __exit__(self, *a):
        self.exited = True
        for p in self.ctx.pages:
            p._closed = True


class ViewSessionTests(unittest.TestCase):
    def setUp(self):
        self.cms = []
        vs._sessions.clear()

        def fake_open(**kw):
            cm = FakeCM()
            self.cms.append(cm)
            return cm

        vs._open_browser = fake_open
        vs._load_cookies = lambda platform: []

    def tearDown(self):
        vs.view_teardown()  # 清空全部会话（同步收口）
        vs._open_browser = vs.__dict__.get('_real_open') or vs._open_browser

    def open(self, url, platform='boss'):
        return vs.view_open(platform, None, url, timeout=10.0)

    def test_first_open_creates_session_and_navigates(self):
        r = self.open('https://www.zhipin.com/job_detail/A1.html')
        self.assertTrue(r.get('ok'))
        self.assertFalse(r.get('reused'))
        self.assertEqual(len(self.cms), 1)
        self.assertIn('A1.html', self.cms[0].anchor.goto_calls[0])

    def test_same_url_reuses_live_page(self):
        self.open('https://www.zhipin.com/job_detail/A1.html')
        r2 = self.open('https://www.zhipin.com/job_detail/A1.html')
        self.assertTrue(r2.get('ok'))
        self.assertTrue(r2.get('reused'))
        self.assertEqual(len(self.cms[0].ctx.pages), 1, '同 URL 不得新开页')
        self.assertEqual(len(self.cms[0].anchor.goto_calls), 1, '复用不重复导航')
        self.assertGreaterEqual(self.cms[0].anchor.front_calls, 1)

    def test_different_url_opens_new_page_without_blocking(self):
        self.open('https://www.zhipin.com/job_detail/A1.html')
        r2 = self.open('https://www.zhipin.com/job_detail/B2.html')
        self.assertTrue(r2.get('ok'))
        self.assertFalse(r2.get('reused'))
        self.assertEqual(len(self.cms[0].ctx.pages), 2, '不同岗位应各自开页')

    def test_closed_page_is_cleaned_and_reopened(self):
        self.open('https://www.zhipin.com/job_detail/A1.html')
        self.cms[0].anchor.fire_close()
        r2 = self.open('https://www.zhipin.com/job_detail/A1.html')
        self.assertTrue(r2.get('ok'))
        self.assertFalse(r2.get('reused'), '关窗后重开应新建页（不指向已关页）')

    def test_anchor_closed_rebuilds_session(self):
        self.open('https://www.zhipin.com/job_detail/A1.html')
        self.cms[0].anchor.fire_close()
        r2 = self.open('https://www.zhipin.com/job_detail/C3.html')
        self.assertTrue(r2.get('ok'))
        self.assertEqual(len(self.cms), 2, '会话死亡应重建')
        self.assertTrue(self.cms[0].exited, '旧会话必须 teardown 释放 profile')

    def test_goto_failure_returns_honest_error(self):
        cm_holder = {}

        def failing_open(**kw):
            cm = FakeCM()
            cm.__enter__()
            for p in cm.ctx.pages:
                p.goto_error = RuntimeError('nav timeout')
            cm_holder['cm'] = cm
            self.cms.append(cm)
            return cm

        vs._open_browser = failing_open
        r = self.open('https://www.zhipin.com/job_detail/X.html')
        self.assertFalse(r.get('ok'))
        self.assertIn('隐身查看失败', str(r.get('error') or ''))

    def test_teardown_releases_and_next_open_recreates(self):
        self.open('https://www.zhipin.com/job_detail/A1.html')
        vs.view_teardown('boss')
        self.assertTrue(self.cms[0].exited)
        r2 = self.open('https://www.zhipin.com/job_detail/A1.html')
        self.assertTrue(r2.get('ok'))
        self.assertEqual(len(self.cms), 2)


if __name__ == '__main__':
    unittest.main(verbosity=1)
