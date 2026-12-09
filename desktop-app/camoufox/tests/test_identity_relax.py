"""身份校验红线内放宽（_chat_target_error / _identity_matches / _truncated_prefix）——纯离线。

守住的事实（2026-12-09 修复spec B）：
  · 602 冲突口径不变（两个完整值明确不等才冲突；截断值不参与冲突判定）；
  · 截断前缀 ≥2 字且 expected 以其开头 → 匹配（放宽）；
  · job_detail 弹窗形态 + expected 双空 → 放行（入口即强身份证据）；
  · 聊天页形态（page_url 不含 job_detail）双空 → 仍拒（500 带诊断）；
  · 500 返回体带 identityProbe（读到/期望/页面形态），渲染层据此自查。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import camoufox_server as srv  # noqa: E402


class IdentityRelaxTests(unittest.TestCase):
    def test_complete_match_passes(self):
        self.assertIsNone(srv._chat_target_error(
            {'recruiterName': '张丽', 'company': '示例科技'}, {'recruiter': '张丽', 'company': '示例科技'}))

    def test_conflict_602_unchanged(self):
        r = srv._chat_target_error({'recruiterName': '张丽'}, {'recruiter': '王芳'})
        self.assertEqual(r.get('code'), 602)

    def test_truncated_prefix_matches(self):
        # 面板宽度不够 → 名字带省略号；前缀 ≥2 字且是 expected 开头 → 放行
        self.assertIsNone(srv._chat_target_error(
            {'recruiterName': '欧阳娜娜子'}, {'recruiter': '欧阳娜…', 'company': ''}))

    def test_truncated_prefix_one_char_rejected(self):
        r = srv._chat_target_error({'recruiterName': '王大明'}, {'recruiter': '王…', 'company': ''})
        self.assertEqual(r.get('code'), 500)

    def test_truncated_prefix_wrong_start_rejected(self):
        r = srv._chat_target_error({'recruiterName': '张丽丽'}, {'recruiter': '李丽…', 'company': ''})
        self.assertEqual(r.get('code'), 500)

    def test_job_detail_modal_empty_expected_passes(self):
        self.assertIsNone(srv._chat_target_error(
            {}, {'recruiter': '', 'company': ''}, page_url='https://www.zhipin.com/job_detail/abc.html'))

    def test_chat_page_empty_expected_still_rejected_with_probe(self):
        r = srv._chat_target_error(
            {}, {'recruiter': '', 'company': ''}, page_url='https://www.zhipin.com/web/geek/chat')
        self.assertEqual(r.get('code'), 500)
        probe = r.get('identityProbe')
        self.assertIn('pageUrl', probe)
        self.assertEqual(probe['pageUrl'], 'https://www.zhipin.com/web/geek/chat')

    def test_probe_carries_read_and_expected(self):
        r = srv._chat_target_error(
            {'recruiterName': '张丽', 'company': '甲公司'},
            {'recruiter': '读不到', 'company': '乙公司'}, page_url='https://www.zhipin.com/web/geek/chat?x=1')
        # 双完整值不等 → 602（conflict 优先于 500，probe 不需要）
        self.assertEqual(r.get('code'), 602)
        r2 = srv._chat_target_error(
            {'recruiterName': '张丽'},
            {'recruiter': '李四…', 'company': ''}, page_url='https://www.zhipin.com/web/geek/chat')
        self.assertEqual(r2.get('code'), 500)
        self.assertEqual(r2['identityProbe']['expectedRecruiter'], '张丽')
        self.assertEqual(r2['identityProbe']['recruiter'], '李四…')


class BackgroundModeTests(unittest.TestCase):
    def tearDown(self):
        srv.set_background_mode  # noqa: B018 - 仅确保导入可用
        from platforms import common
        common._BACKGROUND_OVERRIDE = None

    def test_runtime_override(self):
        from platforms import common
        self.assertTrue(common.background_mode_default() or not common.background_mode_default())  # env 读得动
        common.set_background_mode(False)
        self.assertFalse(common.background_mode_default())
        common.set_background_mode(True)
        self.assertTrue(common.background_mode_default())


if __name__ == '__main__':
    unittest.main()
