"""猎聘薪资码 `salaryCode` 自定义区间必须是整数万 —— 纯离线。

为什么需要它（2026-12-18 真机对照）：月薪 18-30K 换算年薪得到 ``21.6$36``，
pc-search-job 接口直接返回 ``{"flag":0,"code":"-1","msg":"系统错误，请稍后再试！"}``；
页面弹窗文案被风控词表（``请稍后再试``）命中，整批采集按「风控码 35」锁全账号 30 分钟，
而后面的平台全部不再运行。同一会话下去掉薪资、或改成整数 ``22$36``，均正常返回岗位。

守住三件事：
1. 自定义区间只出整数（平台只认整数万）；
2. 取整方向向外：下限向下、上限向上（平台侧粗筛宁可多召回，精确区间由本地薪资硬筛收口）；
3. 结果与 ``src/lib/bossclaw/platformUrls.ts::resolveLiepinSalaryCode`` 一致
   （用例表与 ``scripts/liepin-url-regression.mjs`` 同源，双源同步任一侧改都要红）。
"""
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from platforms import liepin  # noqa: E402

# (设置页薪资期望, 期望 salaryCode) —— 与 scripts/liepin-url-regression.mjs 的薪资断言同源
EXPECTED = {
    '18-30K': '21$36',   # 21.6 向下取整；带小数的 21.6$36 实测触发接口系统错误
    '15-25K': '18$30',
    '12-20k': '14$24',   # 14.4 向下取整
    '10-12K': '12$15',   # 14.4 向上取整
    '20-40K': '24$48',
    '9-11万': '9$11',
    '9.5-11万': '9$11',
    '16-20万': '3',      # 平台年薪档
    '100万以上': '7',
    '2': '2',            # 纯数字档位码透传
    '20K': '',           # 单值无法构成区间 → 不附加
    '不限': '',
    '': '',
}

# 向外取整不变量用例：(薪资期望, 月薪/年薪下限, 月薪/年薪上限, 是否已是万元)
OUTWARD = [
    ('10-12K', 10, 12, False),
    ('12-20k', 12, 20, False),
    ('15-25K', 15, 25, False),
    ('18-30K', 18, 30, False),
    ('20-40K', 20, 40, False),
    ('12.5-18K', 12.5, 18, False),
    ('9.5-11万', 9.5, 11, True),
    ('20.5-30.5w', 20.5, 30.5, True),
]


class LiepinSalaryCodeTest(unittest.TestCase):
    def test_expected_codes_match_platform_verified_table(self):
        for raw, expected in EXPECTED.items():
            with self.subTest(salary=raw):
                self.assertEqual(liepin._resolve_salary(raw), expected)

    def test_custom_range_is_integer_wan(self):
        for raw, _lo, _hi, _wan in OUTWARD:
            code = liepin._resolve_salary(raw)
            with self.subTest(salary=raw, code=code):
                self.assertRegex(code, r'^\d+\$\d+$')

    def test_rounding_is_outward(self):
        for raw, lo, hi, wan in OUTWARD:
            lower, upper = (int(x) for x in liepin._resolve_salary(raw).split('$'))
            annual_lo, annual_hi = (lo, hi) if wan else (lo * 1.2, hi * 1.2)
            with self.subTest(salary=raw):
                self.assertLessEqual(lower, annual_lo + 1e-9)
                self.assertGreaterEqual(upper, annual_hi - 1e-9)
                # 只允许向外扩到一个单位，不能借「多召回」把区间放得太宽
                self.assertGreaterEqual(lower, annual_lo - 1.0 - 1e-9)
                self.assertLessEqual(upper, annual_hi + 1.0 + 1e-9)

    def test_search_url_carries_integer_salary_code(self):
        url = liepin.build_search_url('后端开发工程师', '武汉', '18-30K', 1, {'salary': '18-30K'})
        self.assertIn('salaryCode=21$36', url)
        self.assertIsNone(re.search(r'salaryCode=\d+\.\d', url))

    def test_float_artifacts_do_not_leak(self):
        # 18 * 1.2 在浮点下是 21.599999999999998、30 * 1.2 可能略大于 36：取整后必须是精确的整数万
        self.assertEqual(liepin._custom_range(18 * 1.2, 30 * 1.2), '21$36')
        self.assertEqual(liepin._custom_range(15 * 1.2, 25 * 1.2), '18$30')
        self.assertEqual(liepin._custom_range(3 * 1.2, 5 * 1.2), '3$6')


if __name__ == '__main__':
    unittest.main()
