"""BOSS 隐身采集 JD 补齐（fill_boss_jd）——纯离线，FakePage 假 evaluate。

守住的事实（2026-12-08 实测，见 camoufox_server.py 的 JD 补齐注释）：
joblist.json 的 jobList 节点**没有** jobDesc/postDescription——隐身采集的岗位 description
恒空；修复 = 页面会话内用节点自带 securityId 逐岗调 card.json 回填 postDescription /
activeTimeDesc。护栏（总量上限 / 连续失败熔断 / 失败静默不阻断 / 截断）必须保持。
"""
import sys
import unittest
from pathlib import Path
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import camoufox_server as srv  # noqa: E402


def card_ok(desc='岗位职责：负责后端开发。', active='3日内活跃'):
    return {'code': 0, 'message': 'Success', 'zpData': {'jobCard': {
        'postDescription': desc, 'activeTimeDesc': active,
    }}}


def url_of(sec):
    return f"/wapi/zpgeek/job/card.json?securityId={quote(sec, safe='')}"


def url_of_enc(enc):
    return f"/wapi/zpgeek/job/card.json?encryptJobId={quote(enc, safe='')}"


class FakePage:
    """假 page.evaluate：按 URL 返回预置响应；fail_urls 抛错模拟超时/异常。"""

    def __init__(self, responses=None, fail_urls=()):
        self.calls = []
        self.responses = dict(responses or {})
        self.fail_urls = set(fail_urls)

    def evaluate(self, js, arg=None):
        self.calls.append(arg)
        if arg in self.fail_urls:
            raise RuntimeError('evaluate timed out')
        return self.responses.get(arg, {'code': 17, 'message': '缺少必要参数'})


class FillBossJdTests(unittest.TestCase):
    def setUp(self):
        # 真实 human_sleep 每岗 ~0.8s，测试里换成空转
        self._orig_sleep = srv.human_sleep
        srv.human_sleep = lambda *a, **k: None
        self._orig_cap = srv.JD_FILL_MAX_PER_RUN
        self._orig_streak = srv.JD_FILL_FAIL_STREAK

    def tearDown(self):
        srv.human_sleep = self._orig_sleep
        srv.JD_FILL_MAX_PER_RUN = self._orig_cap
        srv.JD_FILL_FAIL_STREAK = self._orig_streak

    def test_fills_jobdesc_and_hractive(self):
        j = {'encryptJobId': 'J1', 'securityId': 'sec1'}
        page = FakePage({url_of('sec1'): card_ok()})
        filled, attempted = srv.fill_boss_jd(page, [j])
        self.assertEqual((filled, attempted), (1, 1))
        self.assertEqual(j['jobDesc'], '岗位职责：负责后端开发。')
        self.assertEqual(j['hrActive'], '3日内活跃')

    def test_skips_missing_securityid_and_existing_jobdesc(self):
        jobs = [
            {'title': '无任何卡片标识'},                # 无 securityId / encryptJobId → 不请求
            {'securityId': 'sec2', 'jobDesc': '已有'},  # 已有 JD → 不覆盖
        ]
        page = FakePage()
        filled, attempted = srv.fill_boss_jd(page, jobs)
        self.assertEqual((filled, attempted), (0, 0))
        self.assertEqual(page.calls, [])
        self.assertEqual(jobs[1]['jobDesc'], '已有')

    def test_falls_back_to_encrypt_job_id(self):
        # securityId 缺失时退到 encryptJobId（合并上游双参数口径：两个标识都试，换账号不整链路失效）
        j = {'encryptJobId': 'E1'}
        page = FakePage({url_of_enc('E1'): card_ok()})
        filled, attempted = srv.fill_boss_jd(page, [j])
        self.assertEqual((filled, attempted), (1, 1))
        self.assertEqual(j['jobDesc'], '岗位职责：负责后端开发。')

    def test_failure_is_silent_and_job_kept(self):
        j = {'securityId': 'sec3'}
        page = FakePage(fail_urls=(url_of('sec3'),))
        filled, attempted = srv.fill_boss_jd(page, [j])  # 不抛出
        self.assertEqual((filled, attempted), (0, 1))
        self.assertNotIn('jobDesc', j)

    def test_streak_breaker_stops_rest(self):
        srv.JD_FILL_FAIL_STREAK = 2
        bad, good = {'securityId': 's-bad'}, {'securityId': 's-good'}
        page = FakePage({url_of('s-good'): card_ok()}, fail_urls=(url_of('s-bad'),))
        jobs = [dict(bad), dict(bad, securityId='s-bad2'), dict(bad, securityId='s-bad3'), good]
        srv.fill_boss_jd(page, jobs)
        # 连续 2 次失败后熔断：第 3 个失败岗与 good 岗都不再请求
        self.assertEqual(len(page.calls), 2)
        self.assertNotIn('jobDesc', jobs[3])

    def test_per_run_cap(self):
        srv.JD_FILL_MAX_PER_RUN = 1
        jobs = [{'securityId': f'sec{i}'} for i in range(5)]
        page = FakePage({url_of(f'sec{i}'): card_ok() for i in range(5)})
        filled, attempted = srv.fill_boss_jd(page, jobs)
        self.assertEqual(attempted, 1)
        self.assertEqual(len(page.calls), 1)

    def test_description_truncated(self):
        long_desc = 'x' * (srv.JD_FILL_DESCRIPTION_MAX + 100)
        j = {'securityId': 'sec9'}
        page = FakePage({url_of('sec9'): card_ok(desc=long_desc)})
        srv.fill_boss_jd(page, [j])
        self.assertEqual(len(j['jobDesc']), srv.JD_FILL_DESCRIPTION_MAX)

    def test_existing_hractive_not_overwritten(self):
        j = {'securityId': 'sec1', 'hrActive': '在线'}
        page = FakePage({url_of('sec1'): card_ok()})
        srv.fill_boss_jd(page, [j])
        self.assertEqual(j['hrActive'], '在线')


if __name__ == '__main__':
    unittest.main()
