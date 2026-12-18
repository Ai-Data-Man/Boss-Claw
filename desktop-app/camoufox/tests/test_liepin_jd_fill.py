"""猎聘 JD 补齐（逐岗同源抓取详情页）—— 纯离线，不开浏览器、不联网。

背景（2026-12-18）：猎聘列表接口不带 JD，入库的猎聘岗位只能靠标题匹配。JD 在详情页服务端直出的
dd[data-selector="job-intro-content"] 里，用页面会话内的同源 fetch 取文档即可（每岗 1 个请求）。
补 JD 会显著增加对平台的请求量，所以这里守住的是**防风控口径**（对照 BOSS fill_boss_jd 只严不松）：
1. 只抓站内岗位详情页；已有 JD、缓存命中的不再请求；单次有上限；
2. 每次抓取之间有带抖动的间隔；
3. 403 / 429 或验证、频控页 → 立即停止并上报遇险原因（骨架按风控码 35 收口）；
4. 普通失败走连续失败熔断，不阻断采集；404（岗位已下线）不算失败。
"""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from platforms import liepin  # noqa: E402
from platforms.models import JobCandidate  # noqa: E402

JOB_A = 'https://www.liepin.com/job/1001.shtml'
JOB_B = 'https://www.liepin.com/a/1002.shtml'
JOB_C = 'https://www.liepin.com/job/1003.shtml'


def detail_page(jd_html, before='', after=''):
    """按真机结构拼一个最小详情页（section.job-intro-container > dl.paragraph > dt + dd[data-selector]）。"""
    return (f'<html><body>{before}<section class="warm-tip-container"><dl class="paragraph-box inner-hidden">'
            f'<dd>猎聘温馨提示：请勿缴纳任何费用</dd></dl></section>'
            f'<section class="job-intro-container"><dl class="paragraph"><dt>职位介绍</dt>'
            f'<dd data-selector="job-intro-content">{jd_html}</dd></dl></section>{after}</body></html>')


class FakePage:
    """page.evaluate(JD_FETCH_JS, url) 的桩：按 URL 返回 {status, body}，并记录请求次数。"""

    def __init__(self, responses):
        self.responses = responses
        self.calls = []

    def evaluate(self, script, url=None):
        self.calls.append(url)
        return self.responses.get(url, {'status': 404, 'body': ''})


def job(index, url):
    return JobCandidate(platform='liepin', jobId=str(1000 + index), title=f'岗位{index}', url=url)


class ExtractJdTest(unittest.TestCase):
    def test_extracts_only_the_job_intro_block_with_line_breaks(self):
        html = detail_page('<p>岗位职责<br>1. 负责&nbsp;后端接口开发。</p><p>任职要求</p><ul><li>本科及以上</li></ul>',
                           before='<div class="job-title">高级后端工程师</div>')
        self.assertEqual(liepin.extract_liepin_jd(html),
                         '岗位职责\n1. 负责 后端接口开发。\n任职要求\n本科及以上')

    def test_ignores_script_and_style_inside_the_block(self):
        html = detail_page('<p>岗位职责</p><script>var a = "<p>x</p>";</script><style>.a{}</style><p>负责开发</p>')
        self.assertEqual(liepin.extract_liepin_jd(html), '岗位职责\n负责开发')

    def test_returns_empty_without_the_anchor(self):
        self.assertEqual(liepin.extract_liepin_jd('<html><body><dd>没有锚点</dd></body></html>'), '')
        self.assertEqual(liepin.extract_liepin_jd(''), '')

    def test_does_not_swallow_following_sections(self):
        html = detail_page('职责：开发', after='<section class="company-info"><dd>公司简介不该出现在 JD 里</dd></section>')
        self.assertEqual(liepin.extract_liepin_jd(html), '职责：开发')


class JobUrlTest(unittest.TestCase):
    def test_only_on_site_job_detail_pages(self):
        ok = liepin._is_liepin_job_url
        self.assertTrue(ok(JOB_A) and ok(JOB_B))
        for bad in ('https://ats.example.com/job/1.shtml', 'http://www.liepin.com/job/1.shtml',
                    'https://www.liepin.com/company/1.shtml', 'https://notliepin.com/job/1.shtml', '', None):
            with self.subTest(url=bad):
                self.assertFalse(ok(bad))


class FillLiepinJdTest(unittest.TestCase):
    def setUp(self):
        liepin._JD_CACHE.clear()
        self._sleep = patch.object(liepin, 'human_sleep', lambda *a, **k: self.gaps.append(a))
        self.gaps = []
        self._sleep.start()

    def tearDown(self):
        self._sleep.stop()
        liepin._JD_CACHE.clear()

    def test_fills_missing_jd_and_keeps_human_pacing(self):
        page = FakePage({JOB_A: {'status': 200, 'body': detail_page('职责：开发 A')},
                         JOB_B: {'status': 200, 'body': detail_page('职责：开发 B')}})
        jobs = [job(1, JOB_A), job(2, JOB_B)]
        self.assertEqual(liepin.fill_liepin_jd(page, jobs), '')
        self.assertEqual([j.description for j in jobs], ['职责：开发 A', '职责：开发 B'])
        self.assertEqual(len(page.calls), 2)
        # 两条之间只隔一次，间隔 = 基础 4s ±35%，下限 3s
        self.assertEqual(len(self.gaps), 1)
        self.assertEqual(self.gaps[0][0], liepin.JD_FILL_GAP_SECONDS)
        self.assertGreaterEqual(self.gaps[0][2], 3.0)

    def test_skips_jobs_that_already_have_jd_or_are_off_site(self):
        page = FakePage({})
        with_jd = job(1, JOB_A)
        with_jd.description = '已有 JD'
        off_site = job(2, 'https://ats.example.com/job/9.shtml')
        self.assertEqual(liepin.fill_liepin_jd(page, [with_jd, off_site]), '')
        self.assertEqual(page.calls, [])
        self.assertEqual(self.gaps, [])

    def test_cache_hit_does_not_request_again(self):
        page = FakePage({JOB_A: {'status': 200, 'body': detail_page('职责：开发 A')}})
        liepin.fill_liepin_jd(page, [job(1, JOB_A)])
        second = FakePage({})
        again = job(1, JOB_A)
        liepin.fill_liepin_jd(second, [again])
        self.assertEqual((len(page.calls), len(second.calls), again.description), (1, 0, '职责：开发 A'))

    def test_respects_per_run_cap(self):
        page = FakePage({url: {'status': 200, 'body': detail_page('职责：开发')} for url in (JOB_A, JOB_B, JOB_C)})
        with patch.object(liepin, 'JD_FILL_MAX_PER_RUN', 2):
            jobs = [job(1, JOB_A), job(2, JOB_B), job(3, JOB_C)]
            liepin.fill_liepin_jd(page, jobs)
        self.assertEqual(len(page.calls), 2)
        self.assertEqual(jobs[2].description, '')

    def test_stops_and_reports_on_403_or_429(self):
        for status in (403, 429):
            with self.subTest(status=status):
                liepin._JD_CACHE.clear()
                page = FakePage({JOB_A: {'status': status, 'body': ''}})
                reason = liepin.fill_liepin_jd(page, [job(1, JOB_A), job(2, JOB_B)])
                self.assertIn(f'HTTP {status}', reason)
                self.assertEqual(len(page.calls), 1, '遇险后不得再发任何请求')

    def test_stops_and_reports_on_verification_page(self):
        page = FakePage({JOB_A: {'status': 200, 'body': '<html><body>访问验证：请按住滑块拖动</body></html>'}})
        reason = liepin.fill_liepin_jd(page, [job(1, JOB_A), job(2, JOB_B)])
        self.assertIn('访问验证', reason)
        self.assertEqual(len(page.calls), 1)

    def test_generic_error_phrase_is_not_treated_as_risk(self):
        page = FakePage({JOB_A: {'status': 200, 'body': detail_page('岗位职责：系统错误，请稍后再试！也要开发')}})
        self.assertEqual(liepin.fill_liepin_jd(page, [job(1, JOB_A)]), '')

    def test_consecutive_failures_trip_the_breaker_without_blocking_collection(self):
        page = FakePage({})
        page.evaluate = lambda script, url=None: (page.calls.append(url) or {'status': 0, 'error': 'net::ERR'})
        jobs = [job(i, f'https://www.liepin.com/job/{700 + i}.shtml') for i in range(1, 6)]
        self.assertEqual(liepin.fill_liepin_jd(page, jobs), '')
        self.assertEqual(len(page.calls), liepin.JD_FILL_FAIL_STREAK)

    def test_404_is_not_a_failure_and_is_cached(self):
        page = FakePage({JOB_A: {'status': 404, 'body': ''}})
        jobs = [job(i, f'https://www.liepin.com/job/{800 + i}.shtml') for i in range(1, 5)]
        jobs[0] = job(1, JOB_A)
        self.assertEqual(liepin.fill_liepin_jd(page, jobs), '')
        self.assertEqual(len(page.calls), 4, '404 不计入连续失败，后续岗位继续补')

    def test_survives_a_page_that_raises(self):
        class Boom:
            def evaluate(self, script, url=None):
                raise RuntimeError('Execution context was destroyed')
        self.assertEqual(liepin.fill_liepin_jd(Boom(), [job(1, JOB_A)]), '')


if __name__ == '__main__':
    unittest.main()
