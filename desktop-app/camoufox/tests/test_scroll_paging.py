"""无限滚动翻页（猎聘 / 智联）—— 纯离线，不开浏览器、不联网。

背景（2026-12-18 真机）：两家平台的第 2 页都不是整页导航，而是在原页面上滚动加载下一段。
- 智联：窗口滚到底 → 接口发 pageIndex=2（每段 20 条），响应 data.isEndPage=1 表示最后一段；
- 猎聘：左栏岗位列表容器滚到底 → 接口再发一次 pc-search-job；URL 的 currentPage 会被忽略。

守住的行为：
1. 第 2 页起不再整页导航，只滚动；两段结果都进出口，按 jobId 去重；
2. 平台已到最后一段时不再发请求，组合按「采到要求深度」记断点（否则每次都重采）；
3. 滚动后等不到响应按缺口处理：不写断点，也不让 DOM 兜底把上一段再算一遍；
4. 第 1 页页内切换视图时，只采用切换之后到达的响应——即使新响应在钩子返回前就到了也不能丢；
5. 非滚动平台（如 51Job）保持逐页整页导航；猎聘 JD 补齐上限随页数放大。
"""
import os
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from platforms import base, liepin, zhaopin  # noqa: E402
from platforms.models import JobCandidate  # noqa: E402
from platforms.progress import ProgressStore  # noqa: E402

ZP_API = 'https://fe-api.zhaopin.com/c/i/search/positions'
LP_API = 'https://api-c.liepin.com/api/com.liepin.searchfront4c.pc-search-job'
QUERY, CITY = '后端开发工程师', '武汉'


def zp_segment(ids, end=0):
    return {'code': 200, 'data': {'count': 286, 'isEndPage': end,
                                  'list': [{'number': f'Z{i}', 'name': f'岗位{i}', 'companyName': '甲公司',
                                            'salary60': '1.5-2.5万', 'workCity': '武汉'} for i in ids]}}


def lp_segment(ids):
    return {'flag': 1, 'data': {'data': {'jobCardList': [
        {'job': {'jobId': str(i), 'title': f'岗位{i}', 'link': f'https://www.liepin.com/job/{i}.shtml', 'dq': '武汉'},
         'comp': {'compName': '甲公司'}, 'recruiter': {}} for i in ids]}}}


class FakeResponse:
    def __init__(self, url, payload):
        self.url, self.status, self._payload = url, 200, payload
        self.headers = {'content-type': 'application/json; charset=utf-8'}

    def text(self):
        import json
        return json.dumps(self._payload, ensure_ascii=False)


class ScriptedPage:
    """按剧本响应的假页面：导航触发首段，滚动触发下一段；智联第 1 页的回车也可触发首段。"""

    def __init__(self, api, segments, stale=None, respond_to_scroll=True, emit_on_enter=False, dom_cards=()):
        self.api, self.segments, self.stale = api, list(segments), stale
        self.respond_to_scroll, self.emit_on_enter, self.dom_cards = respond_to_scroll, emit_on_enter, list(dom_cards)
        self.handlers, self.next, self.scrolls, self.goto = {}, 0, 0, 0
        self.context = SimpleNamespace(add_cookies=lambda cookies: None)
        page = self
        self.keyboard = SimpleNamespace(press=lambda key: page._emit() if page.emit_on_enter else None)

    def _emit(self):
        if self.next < len(self.segments):
            self.handlers['response'](FakeResponse(self.api, self.segments[self.next]))
            self.next += 1

    def on(self, event, handler):
        self.handlers[event] = handler

    def navigate(self):
        self.goto += 1
        if self.stale is not None:
            self.handlers['response'](FakeResponse(self.api, self.stale))
        if not self.emit_on_enter:
            self._emit()
        return True

    def evaluate(self, script, *args):
        if 'scrollTo' in script or 'scrollTop' in script:      # 滚动加载下一段
            self.scrolls += 1
            if self.respond_to_scroll:
                self._emit()
            return True
        if 'placeholder' in script or 'query-sug' in script:   # 智联第 1 页：页内输入关键词
            return True
        return list(self.dom_cards)                            # DOM 兜底


class RecordingLiepin(liepin.LiepinCollector):
    def __init__(self):
        super().__init__()
        self.fill_calls = []

    def fill_job_descriptions(self, page, jobs, pages=1):
        self.fill_calls.append(pages)
        return ''


class ScrollPagingCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix='bossclaw-scroll-')
        self._env = patch.dict(os.environ, {'BOSSCLAW_DATA_DIR': self._tmp.name})
        self._env.start()
        self.page = None
        self._patches = [patch.object(base, 'open_browser', lambda **kw: self._browser()),
                         patch.object(base, 'load_cookies', lambda platform='boss': []),
                         patch.object(base, 'risk_text_hit', lambda target: ''),
                         patch.object(base, 'human_sleep', lambda *a, **k: None),
                         patch.object(base, 'RENDER_WAIT_INTERVAL_SECONDS', 0),
                         patch.object(base, 'SCROLL_POLL_INTERVAL_SECONDS', 0),
                         patch.object(zhaopin, 'human_sleep', lambda *a, **k: None)]
        for p in self._patches:
            p.start()

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        self._env.stop()
        self._tmp.cleanup()

    def _browser(self):
        page = self.page

        @contextmanager
        def cm(**kwargs):
            yield page

        return cm()

    def _goto(self, target, url, **kwargs):
        return target.navigate()

    def _run(self, collector, page, pages):
        self.page = page
        with patch.object(base, 'goto_stable', self._goto):
            return collector.search_jobs(QUERY, CITY, pages, 'windows', {}, True, None)

    def _entry(self):
        return ProgressStore().combo_entry(*self._key)

    def test_zhaopin_two_segments_without_second_navigation(self):
        self._key = ('zhaopin', CITY, QUERY)
        page = ScriptedPage(ZP_API, [zp_segment(range(20)), zp_segment(range(20, 40))], emit_on_enter=True)
        result = self._run(zhaopin._COLLECTOR, page, 2)
        self.assertTrue(result['ok'])
        self.assertEqual((len(result['jobs']), result['pages']), (40, 2))
        self.assertEqual((page.goto, page.scrolls), (1, 1), '第 2 页只能滚动加载，不能再整页导航')
        self.assertTrue(all(isinstance(j, dict) and j['platform'] == 'zhaopin' for j in result['jobs']))
        self.assertEqual((self._entry()['pages'], self._entry()['count']), (2, 40))

    def test_zhaopin_last_segment_is_not_scrolled_again_and_counts_as_complete(self):
        self._key = ('zhaopin', CITY, QUERY)
        page = ScriptedPage(ZP_API, [zp_segment(range(12), end=1)], emit_on_enter=True)
        result = self._run(zhaopin._COLLECTOR, page, 3)
        self.assertEqual((len(result['jobs']), page.scrolls), (12, 0), '已到最后一段就不再发请求')
        self.assertEqual(self._entry()['pages'], 3, '到尾按「要求深度」记断点，否则下次又会重采')

    def test_zhaopin_scroll_without_response_is_a_gap_not_a_duplicate(self):
        self._key = ('zhaopin', CITY, QUERY)
        card = {'platform': 'zhaopin', 'jobId': 'dom-stale', 'title': '上一段残留的卡片', 'url': 'https://x/jobdetail/a'}
        page = ScriptedPage(ZP_API, [zp_segment(range(20))], respond_to_scroll=False, emit_on_enter=True,
                            dom_cards=[card])
        result = self._run(zhaopin._COLLECTOR, page, 2)
        self.assertEqual((len(result['jobs']), result['pages']), (20, 1), 'DOM 兜底不得把上一段再算一遍')
        self.assertIsNone(self._entry(), '缺口不写断点')

    def test_zhaopin_view_switch_keeps_only_responses_after_the_switch(self):
        self._key = ('zhaopin', CITY, QUERY)
        # 首屏未筛选列表先到（999），回车后关键词结果在钩子返回前就到（1..5）：后者必须保留，前者必须丢弃
        page = ScriptedPage(ZP_API, [zp_segment(range(1, 6))], stale=zp_segment([999]), emit_on_enter=True)
        result = self._run(zhaopin._COLLECTOR, page, 1)
        self.assertEqual(sorted(j['jobId'] for j in result['jobs']), [f'Z{i}' for i in range(1, 6)])

    def test_zhaopin_overlapping_segments_are_deduplicated(self):
        self._key = ('zhaopin', CITY, QUERY)
        page = ScriptedPage(ZP_API, [zp_segment(range(20)), zp_segment(range(15, 35))], emit_on_enter=True)
        result = self._run(zhaopin._COLLECTOR, page, 2)
        self.assertEqual((len(result['jobs']), self._entry()['count']), (35, 35))

    def test_liepin_two_segments_and_jd_cap_follows_pages(self):
        self._key = ('liepin', CITY, QUERY)
        collector = RecordingLiepin()
        page = ScriptedPage(LP_API, [lp_segment(range(42)), lp_segment(range(100, 140))])
        self.page = page
        with patch.object(base, 'goto_stable', self._goto):
            result = collector.search_jobs(QUERY, CITY, 2, 'windows', {}, True, None)
        self.assertEqual((len(result['jobs']), page.goto, page.scrolls), (82, 1, 1))
        self.assertEqual(collector.fill_calls, [2], 'JD 补齐要知道页数，才能放大单次上限')

    def test_liepin_empty_next_segment_ends_without_more_scrolling(self):
        self._key = ('liepin', CITY, QUERY)
        page = ScriptedPage(LP_API, [lp_segment(range(42)), lp_segment([])])
        result = self._run(RecordingLiepin(), page, 4)
        self.assertEqual((len(result['jobs']), page.scrolls, self._entry()['pages']), (42, 1, 4))

    def test_platform_without_scroll_keeps_full_navigation_per_page(self):
        class Paged(base.CollectorBase):
            platform, label, api_hint = 'job51', '前程无忧', ZP_API

            def build_search_url(self, query, city, salary, page=1, criteria=None):
                return f'https://fake.example/p{page}'

            def parse_api_payload(self, root):
                return root['data']['list']

            def format_jobs(self, raw, keyword='', page=0):
                return [JobCandidate(platform='job51', jobId=str(item['number']), title=str(item['name']))
                        for item in raw]

            def dom_cards_js(self):
                return '() => []'

        self._key = ('job51', CITY, QUERY)
        page = ScriptedPage(ZP_API, [zp_segment(range(20)), zp_segment(range(20, 40))])
        result = self._run(Paged(), page, 2)
        self.assertEqual((len(result['jobs']), page.goto, page.scrolls), (40, 2, 0))

    def test_liepin_jd_limit_scales_with_pages(self):
        liepin._JD_CACHE.clear()
        jobs = [JobCandidate(platform='liepin', jobId=str(i), title=f'岗位{i}',
                             url=f'https://www.liepin.com/job/{i}.shtml') for i in range(5)]
        calls = []
        page = SimpleNamespace(evaluate=lambda script, url=None: (calls.append(url) or {'status': 404, 'body': ''}))
        with patch.object(liepin, 'human_sleep', lambda *a, **k: None), patch.object(liepin, 'JD_FILL_MAX_PER_RUN', 2):
            self.assertEqual(liepin.fill_liepin_jd(page, jobs[:4], pages=2), '')
            self.assertEqual(len(calls), 4, '2 页 × 每页 2 条 = 4 条都补')
            calls.clear()
            liepin._JD_CACHE.clear()
            liepin.fill_liepin_jd(page, jobs[:4], pages=1)
            self.assertEqual(len(calls), 2)
        liepin._JD_CACHE.clear()


if __name__ == '__main__':
    unittest.main()
