"""查看会话（/view）——按平台持有常驻可见浏览器，请求只负责「打开到页面就绪」即返回。

背景（2026-12-10 reopen，用户报「查看详情只生效一次后变成默认浏览器」）：
/view 原实现 with open_browser(...) 阻塞至用户关窗（230s 兜底），渲染层 in-flight 键
view:platform:global 把同平台第二次查看当重复操作拒绝 → 调用方回落系统浏览器。

会话与请求分离后：
  · 每平台一个常驻查看上下文（复用持久 profile 与登录态，自动动作占用时由
    open_browser 既有的一次性 profile 降级兜底）；
  · 同 URL 复用已有活页（bring_to_front），不同 URL 各自新开页，互不阻塞；
  · 用户关窗由 page 的 close 事件清理引用（不做 sleep 轮询）；
  · teardown 统一释放（logout/clear/退出收口），下次打开重建。

Playwright 对象有线程亲和：所有会话操作都投递到单线程执行器（与 chat-watch 同模式）。
"""
import threading
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError

from platforms.common import open_browser, load_cookies, log

# 可注入边界（测试用 FakeCM 替换；见 tests/test_view_sessions.py）
_open_browser = open_browser
_load_cookies = load_cookies

_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix='bossclaw-view')
_sessions = {}  # platform -> _Session（全部只在执行器线程内改动）
_guard = threading.RLock()


def _page_closed(page) -> bool:
    try:
        return bool(page.is_closed())
    except Exception:
        return True


def _bring_front(page) -> None:
    try:
        page.bring_to_front()
    except Exception:
        pass  # 前台化失败不影响「已打开」的事实


class _Session:
    """单平台查看会话：anchor 是 open_browser yield 的页（其 .context 可开新 tab）。"""

    def __init__(self, platform_key: str, os_name):
        self.platform = platform_key
        self._cm = _open_browser(os_name=os_name, headless=False, platform=platform_key, background=False)
        self.anchor = self._cm.__enter__()
        self.pages = [self.anchor]
        self.exited = False
        # 登录态与自动动作共用 cookie 存储：新上下文注入一次（沿用旧 /view 行为）
        cookies = _load_cookies(platform_key)
        if cookies:
            try:
                self.anchor.context.add_cookies(cookies)
            except Exception as e:
                log('⚠️', f'[{platform_key}] view 会话注入 Cookie 失败：{e}')
        self._watch(self.anchor)

    def _watch(self, page) -> None:
        try:
            page.once('close', lambda: self._drop(page))
        except Exception:
            pass  # 假页/旧内核无 once：退化为打开时惰性清理

    def _drop(self, page) -> None:
        with _guard:
            try:
                self.pages.remove(page)
            except ValueError:
                pass

    def _live_pages(self):
        with _guard:
            live = [p for p in self.pages if not _page_closed(p)]
            self.pages = live
            return live

    def open(self, url: str) -> dict:
        # 命中同 URL 活页 → 复用（防重复开窗）；页面 URL 归一去掉锚点
        norm = url.split('#')[0]
        for p in self._live_pages():
            if (p.url or '').split('#')[0] == norm:
                _bring_front(p)
                return {'ok': True, 'viewed': True, 'reused': True,
                        'message': '查看窗口已打开（复用现有窗口）'}
        # 首次查看导航锚点页（与原 /view 的单窗行为一致，不额外开标签）
        if not _page_closed(self.anchor) and (self.anchor.url or '') in ('', 'about:blank'):
            self.anchor.goto(url, wait_until='domcontentloaded', timeout=30000)
            _bring_front(self.anchor)
            return {'ok': True, 'viewed': True, 'reused': False,
                    'message': '已用隐身浏览器打开（关闭窗口后下次将重新打开）'}
        page = self.anchor.context.new_page()
        with _guard:
            self.pages.append(page)
        self._watch(page)
        page.goto(url, wait_until='domcontentloaded', timeout=30000)
        _bring_front(page)
        return {'ok': True, 'viewed': True, 'reused': False,
                'message': '已用隐身浏览器打开（关闭窗口后下次将重新打开）'}

    def dead(self) -> bool:
        return self.exited or not self._live_pages() or _page_closed(self.anchor)

    def teardown(self) -> None:
        if self.exited:
            return
        self.exited = True
        try:
            self._cm.__exit__(None, None, None)
        except Exception as e:
            log('⚠️', f'[{self.platform}] view 会话关闭失败：{e}')


def _ensure(platform_key: str, os_name) -> _Session:
    with _guard:
        sess = _sessions.get(platform_key)
        if sess is not None and sess.dead():
            sess.teardown()
            sess = None
        if sess is None:
            sess = _Session(platform_key, os_name)
            _sessions[platform_key] = sess
        return sess


def _dispatch(platform_key: str, os_name, url: str) -> dict:
    try:
        sess = _ensure(platform_key, os_name)
        try:
            return sess.open(url)
        except Exception:
            # 打开失败时该会话可能已坏（内核退出/上下文失效）：释放后重建重试一次，
            # 仍失败才如实报错——不能把「会话坏了」伪装成「查看不可用」。
            if sess.dead():
                sess.teardown()
                with _guard:
                    _sessions.pop(platform_key, None)
                retry = _ensure(platform_key, os_name)
                return retry.open(url)
            raise
    except Exception as e:
        return {'ok': False, 'error': f'隐身查看失败：{str(e)[:120]}'}


def view_open(platform: str, os_name, url: str, timeout: float = 45.0) -> dict:
    """打开（或复用）指定 URL 的查看窗口，页面就绪即返回；窗口由会话持有到用户关闭。"""
    fut = _executor.submit(_dispatch, platform, os_name, url)
    try:
        return fut.result(timeout=timeout)
    except FutureTimeoutError:
        return {'ok': False, 'error': '隐身查看打开超时（引擎繁忙或启动失败），请稍后重试'}


def _teardown_one(platform=None) -> dict:
    with _guard:
        targets = list(_sessions.items()) if platform is None else [(platform, _sessions.get(platform))]
        for key, sess in targets:
            if sess is not None:
                sess.teardown()
                _sessions.pop(key, None)
    return {'ok': True}


def view_teardown(platform: str = None, timeout: float = 30.0) -> dict:
    """释放查看会话（logout/clear 前与退出时调用；platform=None 释放全部）。经执行器保线程亲和。"""
    try:
        fut = _executor.submit(_teardown_one, platform)
        return fut.result(timeout=timeout)
    except FutureTimeoutError:
        return {'ok': False, 'error': '查看会话关闭超时'}
    except RuntimeError:
        # 执行器已关闭（进程退出路径）：直接同步清理
        return _teardown_one(platform)


def view_status() -> dict:
    with _guard:
        return {
            'ok': True,
            'platforms': {
                key: {'pages': len([p for p in s.pages if not _page_closed(p)])}
                for key, s in _sessions.items()
                if not s.exited
            },
        }
