"""智联隐身采集对接现行搜索接口 —— 纯离线。

为什么需要它（2026-12-18 真机）：智联把 ``/sou/jl{city}/p{page}`` 重定向到 ``/jobs/``，
页内回车后搜索结果来自 ``POST fe-api.zhaopin.com/c/i/search/positions``（列表在 ``data.list``）。
采集器此前监听的是旧接口 ``c/i/sou``，接口拦截永远为空，每个搜索组合只剩 DOM 兜底的 1 条岗位，
而且那 1 条没有 JD——多平台采集在智联这一站等于静默失效。

本测试守住：
1. 接口特征只认现行搜索接口（不被详情接口、旧接口误命中）；
2. 解析取 ``data.list``，空响应 / 异常结构返回空列表而不是抛错；
3. 字段映射与真机响应一致，JD 正文、技能、招聘者、地点（城市·区）都进统一候选；
4. 缺 jobId 的条目被丢弃。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from platforms import models, zhaopin  # noqa: E402

REAL_URL = 'https://fe-api.zhaopin.com/c/i/search/positions'

# 按 2026-12-18 真机响应裁剪的最小样例（字段名与嵌套保持原样，取值已脱敏改写）
FULL_ITEM = {
    'name': 'Java后端开发工程师', 'companyName': '某某科技有限公司', 'salary60': '1.3-2.6万·14薪',
    'workCity': '武汉', 'cityDistrict': '江夏', 'education': '本科', 'workingExp': '3-5年',
    'number': 'CC123456789J40000000001', 'jobId': 40000000001,
    'positionURL': 'http://jobs.zhaopin.com/CC123456789J40000000001.htm',
    'welfareLabel': ['五险一金', {'name': '弹性工作'}],
    'jobSkillTags': [{'id': 1, 'name': 'Spring'}, {'id': 2, 'name': 'MySQL'}],
    'staffCard': {'staffName': '王女士', 'hrJob': '招聘顾问', 'id': 1},
    'companySize': '500-999人', 'propertyName': '民营', 'industryName': '互联网',
    'jobDetailData': {'position': {'desc': {'description': '工作职责\n1. 负责后端接口开发。'},
                                       'base': {'positionName': 'Java后端开发工程师'}}},
}
MINIMAL_ITEM = {
    'name': 'java工程师', 'companyName': '某人力资源有限公司', 'salary60': '1.2-1.8万',
    'workCity': '武汉', 'cityDistrict': '', 'education': '本科', 'workingExp': '1-3年',
    'number': 'CC123456789J40000000002', 'staffCard': None, 'jobDetailData': None,
    'positionURL': 'http://jobs.zhaopin.com/CC123456789J40000000002.htm',
}


class ZhaopinSearchApiTest(unittest.TestCase):
    def test_hint_matches_current_search_api_only(self):
        match = zhaopin._COLLECTOR.match_api_url
        self.assertTrue(match(REAL_URL))
        self.assertFalse(match('https://fe-api.zhaopin.com/c/i/jobs/position-detailv3'))
        self.assertFalse(match('https://fe-api.zhaopin.com/c/i/search/base/data'))

    def test_parse_takes_data_list(self):
        parse = zhaopin._COLLECTOR.parse_api_payload
        self.assertEqual(len(parse({'code': 200, 'data': {'count': 284, 'list': [FULL_ITEM, MINIMAL_ITEM]}})), 2)
        for broken in ({}, {'data': None}, {'data': {'count': 0}}, {'data': {'list': None}}, None):
            with self.subTest(payload=broken):
                self.assertEqual(parse(broken), [])

    def test_format_maps_real_fields(self):
        jobs = zhaopin.format_jobs([FULL_ITEM], '后端开发工程师', 1)
        self.assertEqual(len(jobs), 1)
        job = jobs[0]
        self.assertEqual(job.platform, 'zhaopin')
        self.assertEqual(job.jobId, 'CC123456789J40000000001')
        self.assertEqual(job.title, 'Java后端开发工程师')
        self.assertEqual(job.company, '某某科技有限公司')
        self.assertEqual(job.salary, '1.3-2.6万·14薪')
        self.assertEqual(job.location, '武汉·江夏')
        self.assertEqual(job.experience, '3-5年')
        self.assertEqual(job.degree, '本科')
        self.assertEqual(job.labels, ['五险一金', '弹性工作'])
        self.assertEqual(job.skills, ['Spring', 'MySQL'])
        self.assertEqual(job.description, '工作职责\n1. 负责后端接口开发。')
        self.assertEqual(job.recruiterName, '王女士')
        self.assertEqual(job.bossTitle, '招聘顾问')
        self.assertEqual(job.companySize, '500-999人')
        self.assertEqual(job.companyType, '民营')
        self.assertEqual(job.industry, '互联网')
        self.assertEqual(job.url, 'http://jobs.zhaopin.com/CC123456789J40000000001.htm')
        self.assertEqual(job.sourceKeyword, '后端开发工程师')
        self.assertEqual(job.sourcePage, 1)

    def test_format_tolerates_missing_optional_parts(self):
        job = zhaopin.format_jobs([MINIMAL_ITEM], 'java', 1)[0]
        self.assertEqual(job.location, '武汉')
        self.assertEqual((job.description, job.recruiterName, job.bossTitle), ('', '', ''))
        self.assertEqual((job.labels, job.skills), ([], []))

    def test_format_drops_items_without_identity(self):
        jobs = zhaopin.format_jobs([{'name': '无编号岗位'}, 'not-a-dict', None, MINIMAL_ITEM], 'java', 1)
        self.assertEqual([j.jobId for j in jobs], ['CC123456789J40000000002'])

    def test_candidates_carry_jd_to_renderer_payload(self):
        meta = models.candidates_to_job_meta(zhaopin.format_jobs([FULL_ITEM], '后端开发工程师', 1))
        self.assertEqual(meta[0]['jobId'], 'CC123456789J40000000001')
        self.assertIn('后端接口开发', meta[0]['description'])
        self.assertEqual(meta[0]['skills'], ['Spring', 'MySQL'])


if __name__ == '__main__':
    unittest.main()
