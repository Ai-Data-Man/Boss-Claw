"""非 BOSS 平台 /search 路由的出口序列化 —— 纯离线，不开浏览器、不联网、不读真实 Cookie。

为什么需要它（2026-12-18 现场）：猎聘/智联隐身采集第一次真正从接口采到岗位，渲染层却只看到
「返回空：Object of type JobCandidate is not JSON serializable」。采集器出口返回的是 JobCandidate
领域对象，HTTP 桥 ``_send`` 是裸 ``json.dumps``，``candidates_to_job_meta`` 从未接线。更糟的是
「已采完」断点在序列化之前就已落盘，重跑会被当成近期已采过而跳过。此前只验证到采集器函数为止，
没有走 HTTP 这一段，所以没发现。

本测试沿真实链路验证：CollectorBase.search_jobs → platforms.search_jobs → CamoufoxHandler.do_POST
→ 真实 ``_send``：
1. 接口采到的岗位以 dict 过桥，字段是渲染层 JobMeta 口径；
2. 断点只在出口转换成功之后写入，转换抛错时不留「已采完」；
3. DOM 兜底产出的 dict 原样通过。
"""
import importlib
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
_IMPORT_HOME = tempfile.TemporaryDirectory(prefix='bossclaw-search-route-')
sys.path.insert(0, str(HERE.parent))
with patch.object(Path, 'home', return_value=Path(_IMPORT_HOME.name)):
    server = importlib.import_module('camoufox_server')

from platforms import base, registry  # noqa: E402
from platforms.models import JobCandidate  # noqa: E402
from platforms.progress import ProgressStore  # noqa: E402

API = 'https://fake.example/api/search'
PAYLOAD = {'flag': 1, 'data': {'list': [
    {'name': 'Java后端开发工程师', 'comp': '甲公司', 'jd': '工作职责\n1. 负责后端接口开发。'},
    {'name': '全栈工程师', 'comp': '乙公司', 'jd': '负责全栈开发。'},
]}}


class FakeResponse:
    def __init__(self, url, payload):
        self.url = url
        self.status = 200
        self.headers = {'content-type': 'application/json; charset=utf-8'}
        self._payload = payload

    def text(self):
        return json.dumps(self._payload, ensure_ascii=False)


class FakePage:
    def __init__(self, dom_cards):
        self.dom_cards = dom_cards
        self.handlers = {}
        self.context = SimpleNamespace(add_cookies=lambda cookies: None)

    def on(self, event, handler):
        self.handlers[event] = handler

    def evaluate(self, script, *args):
        return list(self.dom_cards)


class DummyCollector(base.CollectorBase):
    """最小采集器：接口响应 → JobCandidate（与三个真实采集器的出口类型一致）。"""
    platform = 'liepin'
    label = '猎聘'
    api_hint = 'fake.example/api/search'

    def build_search_url(self, query, city, salary, page=1, criteria=None):
        return f'https://fake.example/search?q={query}&p={page}'

    def parse_api_payload(self, root):
        return root['data']['list']

    def format_jobs(self, raw, keyword='', page=0):
        return [JobCandidate(platform='liepin', jobId=str(index + 1), title=item['name'],
                             company=item['comp'], description=item['jd'])
                for index, item in enumerate(raw)]

    def dom_cards_js(self):
        return '() => []'


class SearchRouteJsonTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix='bossclaw-search-route-data-')
        self._env = patch.dict(os.environ, {'BOSSCLAW_DATA_DIR': self._tmp.name})
        self._env.start()
        self._original = registry.registry._factories['liepin']
        registry.registry.register('liepin', DummyCollector())

    def tearDown(self):
        registry.registry.register('liepin', self._original)
        self._env.stop()
        self._tmp.cleanup()

    def _post_search(self, dom_cards=()):
        """走真实 do_POST + 真实 _send；只把 socket 写出与浏览器换成假的。"""
        statuses = []
        page = FakePage(dom_cards)

        @contextmanager
        def fake_browser(**kwargs):
            yield page

        def fake_goto(target, url, **kwargs):
            target.handlers['response'](FakeResponse(API, PAYLOAD))
            return True

        handler = server.CamoufoxHandler.__new__(server.CamoufoxHandler)
        handler.path = '/search?token=offline-test'
        handler.server = SimpleNamespace(token='offline-test')
        handler._read_body = lambda: {'platform': 'liepin', 'query': '后端开发工程师', 'city': '武汉', 'pages': 1}
        sink = io.BytesIO()
        handler.wfile = sink
        handler.send_response = lambda status: statuses.append(status)
        handler.send_header = lambda name, value: None
        handler.end_headers = lambda: None
        with patch.object(server, '_token_ok', return_value=True), \
                patch.object(base, 'open_browser', fake_browser), \
                patch.object(base, 'load_cookies', lambda platform='boss': []), \
                patch.object(base, 'goto_stable', fake_goto), \
                patch.object(base, 'risk_text_hit', lambda target: ''):
            handler.do_POST()
        return statuses[0], json.loads(sink.getvalue().decode('utf-8'))

    def test_api_jobs_cross_the_bridge_as_json(self):
        status, body = self._post_search()
        self.assertEqual(status, 200)
        self.assertTrue(body['ok'])
        self.assertEqual(len(body['jobs']), 2)
        first = body['jobs'][0]
        self.assertIsInstance(first, dict)
        self.assertEqual((first['jobId'], first['title'], first['company']), ('1', 'Java后端开发工程师', '甲公司'))
        self.assertIn('后端接口开发', first['description'])
        self.assertEqual(first['platform'], 'liepin')
        # 断点在出口转换之后才写：count 是转换后的条数
        entry = ProgressStore().combo_entry('liepin', '武汉', '后端开发工程师')
        self.assertTrue(entry and entry.get('done'))
        self.assertEqual(entry.get('count'), 2)

    def test_no_checkpoint_when_exit_conversion_fails(self):
        def boom(jobs):
            raise RuntimeError('exit conversion failed')
        with patch.object(base, 'candidates_to_job_meta', boom):
            status, body = self._post_search()
        self.assertEqual(status, 500)
        self.assertFalse(body['ok'])
        self.assertIn('exit conversion failed', body['error'])
        self.assertIsNone(ProgressStore().combo_entry('liepin', '武汉', '后端开发工程师'))

    def test_dom_fallback_dicts_pass_through_unchanged(self):
        card = {'platform': 'liepin', 'jobId': 'dom-1', 'title': '兜底岗位', 'url': 'https://fake.example/job/1'}
        with patch.object(DummyCollector, 'parse_api_payload', lambda self, root: []):
            status, body = self._post_search(dom_cards=[card])
        self.assertEqual(status, 200)
        self.assertEqual(body['jobs'], [card])


if __name__ == '__main__':
    unittest.main()
