"""原生 Camoufox 输入坐标回归。隔离 profile、全部请求本地应答，不加载真实账号。

需已安装 Camoufox 内核；无内核时跳过。
python -I -m unittest discover -s camoufox/tests -p test_native_zoom.py -v
"""
from contextlib import closing
import importlib
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
_IMPORT_HOME = tempfile.TemporaryDirectory(prefix='bossclaw-zoom-import-')
with patch.object(Path, 'home', return_value=Path(_IMPORT_HOME.name)):
    common = importlib.import_module('platforms.common')

HTML = '''<!doctype html><meta charset="utf-8"><style>
body {margin:0;height:1500px} #entry {position:absolute;left:400px;top:200px;width:150px;height:45px}
</style><button id="entry">离线入口</button>
<script>document.documentElement.dataset.count='0';
document.querySelector('#entry').onclick=()=>{
 document.documentElement.dataset.count=String(Number(document.documentElement.dataset.count)+1);
};document.addEventListener('mousemove',e=>{
 document.documentElement.dataset.pointer=JSON.stringify({x:e.clientX,y:e.clientY});
},true);</script>'''


def seed_zoom(profile):
    profile.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(profile / 'content-prefs.sqlite')) as db:
        db.executescript('''
CREATE TABLE groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE settings (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE prefs (id INTEGER PRIMARY KEY, groupID INTEGER REFERENCES groups(id),
 settingID INTEGER NOT NULL REFERENCES settings(id), value BLOB, timestamp INTEGER NOT NULL DEFAULT 0);
CREATE INDEX groups_idx ON groups(name);
CREATE INDEX settings_idx ON settings(name);
CREATE INDEX prefs_idx ON prefs(timestamp, groupID, settingID);
INSERT INTO groups VALUES (1, 'zoom-fixture.invalid');
INSERT INTO settings VALUES (1, 'browser.content.full-zoom');
INSERT INTO prefs VALUES (1, 1, 1, 0.7, 0);
PRAGMA user_version=6;
''')


class NativeZoomTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if common.detect_kernel().get('kind') != 'camoufox':
            raise unittest.SkipTest('未安装原生 Camoufox 内核')

    def test_saved_site_zoom_does_not_shift_native_input_or_modify_saved_zoom(self):
        from camoufox.fingerprints import generate_fingerprint
        fingerprint = generate_fingerprint(os='windows')
        with tempfile.TemporaryDirectory(prefix='bossclaw-native-zoom-') as temp:
            root = Path(temp)
            profile = root / 'profiles' / 'boss'
            seed_zoom(profile)
            with patch.object(common, 'DATA_DIR', root), \
                    patch.object(common, '_PROFILE_ROOT', root / 'profiles'), \
                    patch.object(common, 'load_identity', return_value=fingerprint):
                with common.open_browser(os_name='windows', platform='boss', background=False) as page:
                    page.context.route('**/*', lambda route: route.fulfill(status=200, content_type='text/html', body=HTML))
                    page.goto('https://zoom-fixture.invalid/', wait_until='domcontentloaded')
                    page.mouse.move(300, 100)
                    pointer = json.loads(page.evaluate('document.documentElement.dataset.pointer'))
                    self.assertLessEqual(abs(pointer['x'] - 300), 1)
                    self.assertLessEqual(abs(pointer['y'] - 100), 1)
                    page.locator('#entry').click(timeout=5000)
                    self.assertEqual(page.evaluate('document.documentElement.dataset.count'), '1')
                    self.assertEqual(len(page.context.cookies()), 0, '隔离测试没有读取用户 Cookie')
            with closing(sqlite3.connect(profile / 'content-prefs.sqlite')) as db:
                value = db.execute('SELECT value FROM prefs WHERE groupID=1 AND settingID=1').fetchone()[0]
                self.assertEqual(value, 0.7, '不得删除或改写用户保存的站点缩放')


if __name__ == '__main__':
    unittest.main()
