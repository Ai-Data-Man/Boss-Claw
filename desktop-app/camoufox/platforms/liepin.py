#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
猎聘（Liepin）平台模块 —— 搜索 / 投递 / 扫码登录
============================================
口径来源：get_jobs(loks666) Liepin.java + Auto-JobHunter(jolie-z) liepin_crawler.py
  - 搜索 URL：https://www.liepin.com/zhaopin/?city=&dq=&salaryCode=&currentPage=0&key=
    （薪资参数名以平台自生成链接为准：`salaryCode`，非 `salary`）
  - 数据源：接口 com.liepin.searchfront4c.pc-search-job（on_response 拦截 JSON，
    data.data.jobCardList，每项含 job / comp / recruiter 子对象）；DOM 卡片兜底
  - JD：列表接口不带，采完后在同一页面会话内逐岗同源抓取详情页补齐（见 fill_liepin_jd）
  - 翻页：无限滚动，左栏岗位列表容器滚到底才加载下一段（见 JS_SCROLL_JOB_LIST）
  - 投递：点「聊一聊」→ 填写当前岗位招呼语 → 发送 → 确认文字消息
  - 安全：仅会话打开不计成功；code 35/36/32 类风控立即停止交人工

本模块只保留**平台差异**（常量表 / JS 选择器 / 接口解析 / 按钮定位与确认），
搜索·投递·登录三段骨架统一由 `base.CollectorBase` 提供（对齐 BossHunter 分层）。
"""
import math
import re
import time
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import quote, urlsplit

from .base import CollectorBase
from .filters import build_filter_params
from .models import JobCandidate
from .common import human_sleep, log, risk_text_hit

PLATFORM = 'liepin'

# 城市码（Auto-JobHunter 实测 + get_jobs 配置口径）
CITY_CODES = {
    '全国': '410', '北京': '010', '上海': '020', '天津': '030', '重庆': '040',
    '广州': '050020', '深圳': '050090', '杭州': '070020', '成都': '280020',
    '武汉': '170020', '南京': '060020', '苏州': '060080',
}
# 薪资码（年薪档；用户实测 10万以下=1 / 10-15万=2，其余按平台面板顺序推得）
SALARY_CODES = {
    '10万以下': '1', '10-15万': '2', '16-20万': '3', '21-30万': '4',
    '31-50万': '5', '51-100万': '6', '100万以上': '7',
}
SEARCH_API_HINT = 'com.liepin.searchfront4c.pc-search-job'

def _resolve_city(city: str) -> str:
    c = str(city or '').strip()
    if not c or c in ('不限', '全部', '全国'):
        return CITY_CODES['全国']
    if c in CITY_CODES:
        return CITY_CODES[c]
    for name, code in CITY_CODES.items():
        if name.startswith(c) or c.startswith(name):
            return code
    return CITY_CODES['全国']


def _custom_range(lo: float, hi: float) -> str:
    """年薪自定义区间（万元，整数）。

    猎聘只接受**整数万**：带小数的码（18-30K 换算出的 ``21.6$36``）会让搜索接口直接返回
    ``{"flag":0,"code":"-1","msg":"系统错误，请稍后再试！"}``，页面弹窗再被风控词表命中，
    整批采集被当成「风控码 35」锁 30 分钟（2026-12-18 真机对照：去掉薪资或改成 ``22$36``
    均正常返回岗位）。取整一律向外（下限向下、上限向上）：平台侧只做粗筛，宁可多召回，
    精确区间由本地薪资硬筛收口。与 ``src/lib/bossclaw/platformUrls.ts::liepinCustomRange``
    **双源同步**（改一处必须改另一处）。
    """
    return f'{math.floor(lo + 1e-9)}${math.ceil(hi - 1e-9)}'


def _resolve_salary(salary: str) -> str:
    """薪资期望 → 猎聘 `salaryCode`。

    设置页「薪资期望」是**月薪**自由文本（如 15-25K），猎聘只认**年薪档 / 年薪自定义区间**；
    规则与 `src/lib/bossclaw/platformUrls.ts::resolveLiepinSalaryCode` **双源同步**（改动必须两边一致）：
      1) 纯数字（1-2 位）→ 平台档位码透传（10万以下=1 … 100万以上=7）
      2) 年薪档名（如 16-20万）→ 对应档位码
      3) 年薪自定义区间（万元单位，如 9-11万）→ `9$11`（平台「自定义」写法，整数万）
      4) 月薪区间（K 为单位，如 15-25K）→ 换算年薪（×12 月 ÷ 10）后向外取整 → `18$30`
      5) 其余（单值 20K、不限、无单位区间）→ 不附加（单值无法构成区间，宁可多召回不误杀）
    """
    s = str(salary or '').strip()
    if not s or s in ('不限', '全部', '全国'):
        return ''
    if re.fullmatch(r'\d{1,2}', s):
        return s
    if s in SALARY_CODES:
        return SALARY_CODES[s]
    m = re.fullmatch(r'(\d+(?:\.\d+)?)\s*[-~～至]\s*(\d+(?:\.\d+)?)\s*([万wWkK]?)', s)
    if not m:
        return ''
    lo, hi, unit = float(m.group(1)), float(m.group(2)), (m.group(3) or '').lower()
    if hi < lo:
        lo, hi = hi, lo
    if unit in ('万', 'w'):
        return _custom_range(lo, hi)
    if unit == 'k':
        return _custom_range(lo * 1.2, hi * 1.2)
    return ''


def build_search_url(query: str, city: str, salary: str, page: int = 1,
                     criteria: dict | None = None) -> str:
    """猎聘搜索 URL：城市 / 薪资 / 关键词 + 「基础求职条件」映射的经验·学历·规模·性质·活跃度。

    criteria 为设置页「基础求职条件」（全平台共用）+ HR 活跃度过滤，经
    filters.build_filter_params 翻译成本平台参数（workYearCode / eduLevel / compScale /
    compKind / compStage / pubTime；jobKind 无此筛选不附加）。
    参数名以平台自生成链接为准：**薪资是 `salaryCode`**（不是 `salary`）。
    """
    code = _resolve_city(city)
    sal = _resolve_salary(salary or ((criteria or {}).get('salary') or ''))
    url = (f"https://www.liepin.com/zhaopin/?city={code}&dq={code}"
           f"&currentPage={max(0, page - 1)}")
    if sal:
        url += f"&salaryCode={sal}"
    q = str(query or '').strip()
    if q:
        # M-12：关键词 URL 编码（原直拼 → `C++`/含 & 的 query 会截断或错位）
        url += f"&key={quote(q, safe='')}"
    for k, v in build_filter_params(PLATFORM, criteria).items():
        url += f"&{k}={v}"
    return url


def format_jobs(raw: list, keyword: str = '', page: int = 0) -> list:
    """猎聘 jobCardList → 统一 `JobCandidate` 列表。"""
    out = []
    for item in raw:
        job = item.get('job') or {}
        comp = item.get('comp') or {}
        recruiter = item.get('recruiter') or {}
        job_id = job.get('jobId') or item.get('jobId') or ''
        if not job_id:
            continue
        link = job.get('link') or ''
        if link and not link.startswith('http'):
            link = 'https://www.liepin.com' + link
        out.append(JobCandidate(
            platform=PLATFORM,
            jobId=str(job_id),
            title=job.get('title') or '',
            company=comp.get('compName') or '',
            salary=job.get('salary') or '',
            location=job.get('dq') or '',
            experience=job.get('requireWorkYears') or '',
            degree=job.get('requireEduLevel') or '',
            recruiterName=recruiter.get('recruiterName') or '',
            bossTitle=recruiter.get('recruiterTitle') or '',
            companySize=comp.get('compScale') or '',
            # 猎聘接口**没有**「公司性质」字段：compIndustry 是行业 → 写入 industry；
            # 不得再塞进 companyType（语义错位会让「公司性质」显示成行业）
            companyType='',
            industry=comp.get('compIndustry') or '',
            url=link,
            sourceKeyword=str(keyword or ''),
            sourcePage=int(page or 0),
        ))
    return out


# ============================================================
# JD 补齐：逐岗同源抓取详情页
# ============================================================
# 列表接口不带 JD（job 只有标题 / 薪资 / 地区 / 学历 / 经验 / 链接），JD 在详情页服务端直出的
# dd[data-selector="job-intro-content"] 里（2026-12-18 实测；普通岗位 /job/ 与猎头匿名岗 /a/ 同构）。
# 防风控口径（对照 camoufox_server.fill_boss_jd，只严不松）：
#   · 不做整页导航，只在页面会话内 fetch 文档本身（每岗 1 个请求，不加载图片脚本等资源）；
#   · 间隔 3~5.4s 带抖动（BOSS 的 card.json 是轻量接口才用 0.8s；这里是 17 万字符的完整文档）；
#   · 跨组合缓存：同一岗位在多个关键词下反复出现，命中缓存不再请求；
#   · 遇险即停：403 / 429 或验证、频控页 → 返回原因，骨架按风控码 35 收口；
#     普通失败（网络错误）只走连续失败熔断，不阻断采集。
JD_FETCH_JS = (
    "(u) => fetch(u, { credentials: 'include' })"
    ".then(async r => ({ status: r.status, body: await r.text() }))"
    ".catch(e => ({ status: 0, error: String(e) }))"
)
JD_FILL_MAX_PER_RUN = 60
JD_FILL_GAP_SECONDS = 4.0
JD_FILL_FAIL_STREAK = 3
JD_FILL_DESCRIPTION_MAX = 9000
JD_CACHE_TTL_SECONDS = 6 * 3600
JD_CACHE_MAX_ENTRIES = 2000
# 只认强特征。泛化的「请稍后再试」不在此列：正常页面脚本里也可能出现，误停的代价太高。
JD_RISK_RE = re.compile(
    r'安全验证|访问验证|请按住滑块|访问过于频繁|操作过于频繁|账号异常|当前环境异常|系统检测到异常'
    r'|aliyunwaf_|waf-nc-title'
)
_JOB_INTRO_SELECTOR = 'job-intro-content'
_BLOCK_TAGS = frozenset({'br', 'p', 'div', 'li', 'tr', 'section', 'article',
                         'h1', 'h2', 'h3', 'h4', 'h5', 'h6'})
_JD_CACHE: dict = {}


class _JobIntroParser(HTMLParser):
    """取 dd[data-selector="job-intro-content"] 内的文本；块级标签与 <br> 还原为换行。"""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.depth = 0
        self.skip = 0
        self.parts: list = []

    def handle_starttag(self, tag, attrs):
        if not self.depth:
            if tag == 'dd' and dict(attrs).get('data-selector') == _JOB_INTRO_SELECTOR:
                self.depth = 1
            return
        if tag == 'dd':
            self.depth += 1
        if tag in ('script', 'style'):
            self.skip += 1
        elif tag in _BLOCK_TAGS:
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if not self.depth:
            return
        if tag in ('script', 'style') and self.skip:
            self.skip -= 1
        elif tag in _BLOCK_TAGS and not self.skip:
            self.parts.append('\n')
        if tag == 'dd':
            self.depth -= 1

    def handle_data(self, data):
        if self.depth and not self.skip:
            self.parts.append(data)

    def text(self) -> str:
        lines = [re.sub(r'[ \t\u00a0]+', ' ', line).strip() for line in ''.join(self.parts).split('\n')]
        return '\n'.join(line for line in lines if line)


def extract_liepin_jd(html: str) -> str:
    """详情页 HTML → JD 正文；没有锚点节点时返回空串。"""
    if not html or _JOB_INTRO_SELECTOR not in html:
        return ''
    parser = _JobIntroParser()
    try:
        parser.feed(html)
    except Exception:
        return ''
    return parser.text()[:JD_FILL_DESCRIPTION_MAX]


def _is_liepin_job_url(url: str) -> bool:
    """只抓站内岗位详情页（/job/、/a/）；外链岗位不请求。"""
    try:
        u = urlsplit(str(url or ''))
    except Exception:
        return False
    host = (u.hostname or '').lower()
    on_site = host == 'liepin.com' or host.endswith('.liepin.com')
    return u.scheme == 'https' and on_site and (u.path.startswith('/job/') or u.path.startswith('/a/'))


def _jd_cache_get(key: str):
    hit = _JD_CACHE.get(key)
    if not hit:
        return None
    if time.time() > hit[0]:
        _JD_CACHE.pop(key, None)
        return None
    return hit[1]


def _jd_cache_put(key: str, text: str) -> None:
    if len(_JD_CACHE) >= JD_CACHE_MAX_ENTRIES:
        _JD_CACHE.clear()
    _JD_CACHE[key] = (time.time() + JD_CACHE_TTL_SECONDS, text)


def fill_liepin_jd(page, jobs: list, pages: int = 1) -> str:
    """逐岗补 JD（原地写入 JobCandidate.description）。返回遇险原因，空串 = 正常结束。

    pages 是本次采集的页数：单次上限按页数放大（每页 JD_FILL_MAX_PER_RUN 条），多页时第 2 页的岗位才不会没有 JD。
    """
    limit = JD_FILL_MAX_PER_RUN * max(1, int(pages or 1))
    todo = []
    for job in jobs:
        url = str(getattr(job, 'url', '') or '')
        if str(getattr(job, 'description', '') or '').strip() or not _is_liepin_job_url(url):
            continue
        key = str(getattr(job, 'jobId', '') or '') or url
        cached = _jd_cache_get(key)
        if cached is not None:
            job.description = cached
            continue
        if len(todo) < limit:
            todo.append((key, job))
    filled = streak = 0
    for index, (key, job) in enumerate(todo):
        if index:
            human_sleep(JD_FILL_GAP_SECONDS, 0.35, JD_FILL_GAP_SECONDS * 0.75)
        try:
            res = page.evaluate(JD_FETCH_JS, job.url) or {}
        except Exception as e:
            res = {'status': 0, 'error': str(e)[:80]}
        status = int(res.get('status') or 0)
        if status in (403, 429):
            log('⚠️', f'[liepin] JD 补齐被 HTTP {status} 拦截，立即停止并按风控收口')
            return f'详情页请求被拒（HTTP {status}）'
        body = str(res.get('body') or '')
        hit = JD_RISK_RE.search(body) if body else None
        if hit:
            log('⚠️', f'[liepin] JD 补齐命中「{hit.group(0)}」，立即停止并按风控收口')
            return f'详情页出现「{hit.group(0)}」'
        if status != 200 and status != 404:
            streak += 1
            log('⚠️', f'[liepin] JD 补齐失败（HTTP {status} {str(res.get("error") or "")[:60]}）')
            if streak >= JD_FILL_FAIL_STREAK:
                log('⚠️', f'[liepin] JD 补齐连续失败 {streak} 次，熔断停止（余下岗位按无 JD 入库）')
                break
            continue
        # 200 或 404（岗位已下线）：都是「确实拿到了页面」，记入缓存、不计失败
        streak = 0
        jd = extract_liepin_jd(body)
        _jd_cache_put(key, jd)
        if jd:
            job.description = jd
            filled += 1
    if todo:
        log('📄', f'[liepin] JD 补齐：成功 {filled} / 尝试 {len(todo)} 条')
    return ''


# 翻页 = 无限滚动：把左栏岗位列表容器滚到底，页面自己请求下一段（2026-12-18 实测：滚动后接口再发一次
# pc-search-job，第 2 段 42 条、第 3 段 40 条，与第 1 段零重叠）。URL 里的 currentPage 在初始化时被忽略，
# 整页导航只会又拿回第 1 段。优先用稳定语义类 job-list-box，找不到再按几何特征兜底（左栏、可滚动）。
JS_SCROLL_JOB_LIST = r"""() => {
  const box = document.querySelector('.job-list-box')
    || [...document.querySelectorAll('div, section, ul, main')].find(el => {
        const r = el.getBoundingClientRect();
        return el.scrollHeight > el.clientHeight + 80 && el.clientHeight > 250 && r.x < 650 && r.width < 650;
      });
  if (!box) return false;
  box.scrollTop = box.scrollHeight;
  return true;
}"""

# DOM 卡片兜底提取（接口拦截失败时用）
JS_DOM_CARDS = r"""() => {
    const out = [];
    const text = (el) => (el.textContent || '').trim().replace(/\s+/g, ' ');
    // 卡片候选：`job-card-pc-container` 是 get_jobs(Locators.JOB_CARDS) 的每卡容器语义类；
    // 其余为稳定属性 / URL 形态。**禁止**加入 CSS Modules 哈希类名（每次发布都变）。
    const cards = Array.from(document.querySelectorAll(
        'div[class*="job-card-pc-container"], a[data-nick="job-detail-job-info"], li[data-tlg-ext], [class*="job-card"], [class*="jobCard"], li'
    ));
    // jobId 提取（get_jobs(Liepin.java)::extractJobIdFromCard 口径）：
    // data-tlg-ext 先 URL 解码再 JSON 解析 → 退回转义正则 → 退回解码后正则 → data-tlg-scm 的 jobId=
    const jobIdFromCard = (c) => {
        const ext = c.getAttribute('data-tlg-ext') || '';
        if (ext) {
            try {
                const obj = JSON.parse(decodeURIComponent(ext));
                if (obj && obj.jobId) return String(obj.jobId);
            } catch (e) {}
            let m = ext.match(/jobId[\\":=]+(\d+)/);
            if (m) return m[1];
            try {
                m = decodeURIComponent(ext).match(/jobId[\\":=]+(\d+)/);
                if (m) return m[1];
            } catch (e) {}
        }
        const scm = c.getAttribute('data-tlg-scm') || '';
        const m2 = scm.match(/jobId=(\d+)/);
        return m2 ? m2[1] : '';
    };
    const seen = new Set();
    for (const c of cards) {
        if (seen.has(c)) continue; seen.add(c);
        const t = text(c);
        if (!t || t.length < 10 || t.length > 900) continue;
        const a = c.querySelector('a[href*="/job/"]');
        let jobId = jobIdFromCard(c);
        if (!jobId && a && a.href) {
            const m = a.href.match(/job[\\/]*(\d+)/);
            if (m) jobId = m[1];
        }
        if (!jobId) continue;
        out.push({
            platform: 'liepin',
            jobId: String(jobId),
            title: text(c.querySelector('[class*="job-title"], [class*="ellipsis-1"], h3') || c).slice(0, 120) || '岗位',
            company: text(c.querySelector('[class*="company"], [class*="comp-name"]') || c).slice(0, 80) || '',
            salary: text(c.querySelector('[class*="salary"], [class*="job-salary"]') || c).slice(0, 40) || '',
            location: text(c.querySelector('[class*="area"], [class*="dq"], [class*="address"]') || c).slice(0, 60) || '',
            experience: '', degree: '', labels: [], skills: [], description: '',
            recruiterName: text(c.querySelector('[class*="recruiter"], [class*="hr-name"], [class*="name"]') || c).slice(0, 40) || '',
            bossTitle: '', companySize: '', companyType: '', industry: '',
            url: a ? a.href : ''
        });
    }
    return out;
}"""

# 「职伴·AI求职」引导浮层：挂在 body 下的绝对定位卡片（role=dialog，data-nick=dora-entry-guide），
# 位置正好压住岗位详情页的「聊一聊」按钮，点击会被它拦截（2026-12-18 现场日志：intercepts pointer events）。
# 只点它自己的关闭按钮（aria-label="关闭"），不碰「抢先体验」；锚点不依赖哈希类名。
JS_DISMISS_GUIDE = r"""() => {
  const visible = (el) => { try { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch (e) { return false; } };
  const dialogs = [...document.querySelectorAll('[data-nick="dora-entry-guide"][role="dialog"]')].filter(visible);
  if (!dialogs.length) return false;
  let closed = false;
  for (const dlg of dialogs) {
    const btn = dlg.querySelector('button[aria-label="关闭"]');
    if (btn) { btn.click(); closed = true; }
  }
  return closed;
}"""

# 「聊一聊」按钮定位（标记 data-liepin-chat-btn）。
# 只标记真正的动作元素（button / a / role=button），不标记包着它的容器：容器与按钮文字相同、长度也相同，
# 按长度排序时文档序在前的容器会胜出，而容器的中心点可能是空白（2026-12-18 真机：div.apply-box 宽 384、
# 里面的 a.btn-main 靠右宽 160，点容器中心「成功」却什么都没发生，聊天窗口不开，报「目标会话未就绪」）。
JS_FIND_CHAT_BTN = r"""(pat) => {
    for (const stale of Array.from(document.querySelectorAll('[data-liepin-chat-btn]'))) stale.removeAttribute('data-liepin-chat-btn');
    const all = Array.from(document.querySelectorAll('button, a, [role="button"], span, div'));
    const text = (el) => (el.textContent || '').trim().replace(/\s+/g, ' ');
    const visible = (el) => { try { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch(e) { return false; } };
    const re = new RegExp(pat);
    const hits = all.filter(el => visible(el) && text(el).length <= 10 && re.test(text(el)));
    if (!hits.length) return '';
    const actionable = hits.filter(el => el.matches('button, a, [role="button"]'));
    const leaves = hits.filter(el => el.children.length === 0);
    const pool = actionable.length ? actionable : (leaves.length ? leaves : hits);
    pool.sort((a, b) => text(a).length - text(b).length);
    pool[0].setAttribute('data-liepin-chat-btn', '1');
    return text(pool[0]);
}"""

# 全新沟通的按钮文案（已有会话时猎聘显示「继续沟通」一类）
FRESH_CHAT_LABEL_RE = re.compile(r'^聊\s*一\s*聊$')


def is_platform_auto_greeting(target: dict, fresh: bool) -> bool:
    """刚点「聊一聊」打开的全新会话里，唯一一条本人消息是否就是猎聘自动发出的 App 预设招呼语。

    预设文案由用户在猎聘 App 里自定（2026-12-18 真机为「您好，看了贵司的X职位，与我的经历非常匹配，希望详谈，感谢！」），
    与 liepin-im.cjs 按固定模板识别的「平台默认句」不是同一句，按内容认不出来，所以按会话形态认：
    全新会话 + 恰好一条本人消息 + 没有对方消息。经「继续沟通」进入的已有会话不走这条豁免。
    """
    return bool(fresh and target.get('outgoing') == 1 and not target.get('incoming'))


def liepin_skip_reason(target: dict, fresh: bool) -> str:
    """打开会话后是否应跳过首发（返回原因；空串 = 可以发）。"""
    auto = is_platform_auto_greeting(target, fresh)
    if target.get('matching'):
        return '目标会话已发送与当前工作台文案相同的消息，跳过重复发送'
    if target.get('incoming'):
        return '目标会话已有招聘方回复，请在聊天中继续沟通，跳过首次招呼语'
    if target.get('nonDefaultOutgoing') and not auto:
        return '目标会话已有平台默认句以外的本人消息，跳过重复发送'
    return ''


def liepin_skip_result(target: dict, fresh: bool) -> dict | None:
    """打开会话后不应首发时返回给渲染层的结果（可以发则返回 None）。

    招聘方已经发来消息的，回 code 700 + needsReply + hasHrMessage（与 BOSS 的「HR 待回复转人工」同一口径），
    而不是和「本人以前发过」共用 701：2026-12-18 现场，猎头 12 月 9 日发来的消息在等回复，
    岗位却被笼统记成「跳过重复打招呼」，提示语还写着「最后一条是我方消息」。
    """
    reason = liepin_skip_reason(target, fresh)
    if not reason:
        return None
    if target.get('incoming'):
        return {'ok': False, 'code': 700, 'sent': False, 'needsReply': True, 'hasHrMessage': True,
                'hrLastMessage': str(target.get('lastIncoming') or '')[:200], 'message': reason}
    return {'ok': False, 'code': 701, 'sent': False, 'alreadyChatted': True, 'message': reason}


def liepin_real_traffic_appeared(target: dict, fresh: bool) -> bool:
    """填写 / 发送期间会话里是否出现了不该有的消息（平台自动招呼语不计）。"""
    return bool(target.get('matching') or target.get('incoming')
                or (target.get('nonDefaultOutgoing') and not is_platform_auto_greeting(target, fresh)))

# 与 Electron 共用 DOM 范围、编辑器、发送按钮和消息确认，避免两通道各猜一套选择器。
#
# issue #24：这个脚本**不能在导入期读**（原实现是模块级 `_IM_SOURCE = (...).read_text()`）。
# 打包态若 electron/preload/liepin-im.cjs 只进了 app.asar 而没有落盘，导入期读取会抛
# FileNotFoundError —— 而这段导入位于 platforms/__init__ → registry 的链路上，
# 等于**四个平台一起不可用**、桥进程直接退出，UI 只看到一句模糊的「引擎未就绪」。
#
# 打包层面的根因已由 asarUnpack（PR #25）+ packaging-unpack-regression 修掉，这里做的是**失败域收敛**：
# 改成首次投递时按需加载，万一将来打包配置又漂移，坏的只是「猎聘投递」这一条动作，
# 而不是整个隐身引擎起不来；报错也带上实际尝试的路径，便于用户直接贴给我们。
_IM_SOURCE_CACHE = None
_JS_DELIVERY_SNAPSHOT_CACHE = None


def _im_source_path() -> Path:
    """投递脚本在源码树 / 解包目录中的位置（camoufox/ 与 electron/ 同级）。"""
    return Path(__file__).resolve().parents[2] / 'electron' / 'preload' / 'liepin-im.cjs'


def _load_im_source() -> str:
    global _IM_SOURCE_CACHE
    if _IM_SOURCE_CACHE is not None:
        return _IM_SOURCE_CACHE
    path = _im_source_path()
    try:
        source = path.read_text(encoding='utf-8')
    except OSError as exc:
        raise RuntimeError(
            f'猎聘投递脚本缺失（{path}）：{exc}. '
            '打包版请确认 electron/preload/liepin-im.cjs 已随 asarUnpack 落盘（issue #24）。'
        ) from exc
    if not source.strip():
        raise RuntimeError(f'猎聘投递脚本为空（{path}），请检查打包是否完整。')
    _IM_SOURCE_CACHE = source
    return source


def _delivery_snapshot_script() -> str:
    global _JS_DELIVERY_SNAPSHOT_CACHE
    if _JS_DELIVERY_SNAPSHOT_CACHE is None:
        _JS_DELIVERY_SNAPSHOT_CACHE = ('(args) => { const module = {exports:{}}; ' + _load_im_source()
                                       + '; return module.exports.snapshotLiepinDelivery(document, args); }')
    return _JS_DELIVERY_SNAPSHOT_CACHE

# 投递成功后的收尾：关闭聊天窗口（① get_jobs 的 IM 面板关闭图标 → ② 通用关闭按钮兜底）
JS_CLOSE_CHAT = r"""() => {
    const closeIcon = document.querySelector('div.__im_basic__contacts-title svg');
    if (closeIcon) {
        try { closeIcon.click(); return; } catch (e) {}
    }
    const all = Array.from(document.querySelectorAll('button, [role="button"], [class*="close"], [class*="dialog"] [class*="close"]'));
    const text = (el) => (el.textContent || '').trim();
    const visible = (el) => { try { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch(e) { return false; } };
    const hit = all.find(el => visible(el) && (/^(关闭|×|X)$/.test(text(el)) || /close/i.test(el.className || '')));
    if (hit) hit.click();
}"""


class LiepinCollector(CollectorBase):
    platform = PLATFORM
    label = '猎聘'
    home_url = 'https://www.liepin.com'
    login_url = 'https://www.liepin.com/login/'
    login_host = 'liepin.com'
    api_hint = SEARCH_API_HINT
    # 详情页 URL 特征（投递时需再导航一次）
    detail_markers = ('/job/',)
    # 接口数据等待轮询次数（实测 6 次足够；对齐改造前取值）
    capture_wait_attempts = 6
    # 会话已存在时，也要读取消息历史判断是否需要跳过。
    supports_already_sent = True
    # 第 2 页起在原页面滚动加载（见 JS_SCROLL_JOB_LIST）
    load_more_js = JS_SCROLL_JOB_LIST
    # 确认最长等待 15s + 收尾停顿 2.5s（对齐改造前取值）
    confirm_timeout_seconds = 15.0
    confirm_settle_seconds = 2.5

    # ---------- 采集差异 ----------
    def build_search_url(self, query, city, salary, page=1, criteria=None) -> str:
        return build_search_url(query, city, salary, page, criteria)

    def match_api_url(self, url: str) -> bool:
        """排除 `pc-search-job-cond-init`：同前缀的筛选字典接口，返回的不是岗位列表。

        （get_jobs(Liepin.java) 在请求/响应两侧同样显式排除该接口。）
        """
        return super().match_api_url(url) and 'pc-search-job-cond-init' not in (url or '')

    def parse_api_payload(self, root: dict) -> list:
        """pc-search-job → jobCardList（兼容 data.data 与 data 两层包裹）。"""
        data = (root or {}).get('data') or {}
        inner = data.get('data') if isinstance(data, dict) else None
        cards = inner.get('jobCardList') if isinstance(inner, dict) else None
        if not cards:
            cards = data.get('jobCardList') if isinstance(data, dict) else None
        return cards if isinstance(cards, list) else []

    def format_jobs(self, raw, keyword='', page=0) -> list:
        return format_jobs(raw, keyword, page)

    def dom_cards_js(self) -> str:
        return JS_DOM_CARDS

    def fill_job_descriptions(self, page, jobs, pages: int = 1):
        return fill_liepin_jd(page, jobs, pages)

    def at_last_page(self) -> bool:
        """猎聘接口不返回是否最后一段：下一段响应的岗位列表为空即视为到底。"""
        last = (self._capture or {}).get('last')
        return isinstance(last, dict) and not self.parse_api_payload(last)

    # 最近一次定位到的动作按钮文案（「聊一聊」= 全新沟通；「继续沟通」= 已有会话）
    _action_label = ''

    # ---------- 投递差异 ----------
    def find_action_button(self, page):
        """定位「聊一聊」或「继续聊」，打开后再核对消息，按钮态不计为发送成功。"""
        try:
            hit = page.evaluate(
                JS_FIND_CHAT_BTN,
                r'聊\s*一\s*聊|继续\s*聊|继续\s*沟通|和\s*TA\s*聊聊|与\s*TA\s*聊聊|和\s*他\s*聊聊|和\s*她\s*聊聊',
            )
            if not hit:
                return 'not_found', None
            loc = page.locator('[data-liepin-chat-btn]').first
            if loc.count() <= 0:
                return 'not_found', None
            self._action_label = str(hit)
            return 'ready', loc
        except Exception:
            return 'not_found', None

    def confirm_sent(self, page) -> bool:
        # 不能再以窗口出现或“继续聊”作为已发送；finish_action 完成实际发送和确认。
        return False

    def before_action(self, page):
        return page.evaluate(_delivery_snapshot_script(), {'phase': 'before'})

    def dismiss_overlays(self, page) -> bool:
        try:
            return bool(page.evaluate(JS_DISMISS_GUIDE))
        except Exception:
            return False

    def finish_action(self, page, greeting: str, before=None) -> dict:
        text = ' '.join(str(greeting or '').split())
        def unconfirmed(message):
            return {'ok': False, 'code': 501, 'sent': False, 'needsReview': True, 'message': message}
        def blocked():
            if risk_text_hit(page):
                return {'ok': False, 'code': 35, 'sent': False, 'message': '猎聘出现安全验证，已暂停，请人工核对'}
            if self._limit_hit(page):
                return {'ok': False, 'code': 32, 'sent': False, 'message': self.limit_message()}
            return None
        def snapshot():
            return page.evaluate(_delivery_snapshot_script(), {'greeting': text})
        def marked_locator(attribute):
            hits = [frame.locator(f'[{attribute}="active"]') for frame in page.frames]
            hits = [hit for hit in hits if hit.count() == 1]
            if len(hits) != 1:
                raise RuntimeError('目标会话标记不唯一')
            return hits[0]
        try:
            if len(text) < 8:
                return unconfirmed('猎聘招呼语为空或过短，已停止发送')
            fresh = bool(FRESH_CHAT_LABEL_RE.match(self._action_label or ''))
            deadline = time.time() + 15
            target = None
            while time.time() < deadline:
                stopped = blocked()
                if stopped: return stopped
                target = snapshot()
                if target.get('changed'): return unconfirmed('猎聘目标会话已变化，请人工核对')
                if target.get('ready'): break
                human_sleep(0.25, 0.2, 0.1)
            if not target or not target.get('ready'):
                return unconfirmed('猎聘目标会话未就绪，请人工核对')
            skip = liepin_skip_result(target, fresh)
            if skip:
                return skip
            if target.get('editorText'):
                return unconfirmed('猎聘输入框已有未发送草稿，请人工核对，程序不会覆盖')
            heading = target.get('heading')
            marked_locator('data-bossclaw-liepin-editor').fill(text, timeout=5000)
            deadline = time.time() + 5
            while time.time() < deadline:
                stopped = blocked()
                if stopped: return stopped
                state = snapshot()
                if not state.get('ready') or state.get('heading') != heading:
                    return unconfirmed('猎聘目标会话已变化，已停止发送')
                if state.get('editorText') == text and state.get('sendReady'): break
                human_sleep(0.2, 0.2, 0.1)
            else:
                if state.get('editorText') != text:
                    return unconfirmed(f'猎聘输入文字核对失败（应为 {len(text)} 字，读到 {len(state.get("editorText", ""))} 字），已保留草稿，请人工核对')
                readiness = state.get('readiness') or {}
                details = (f'官方按钮 {readiness.get("officialSendButtons", 0)}，'
                           f'禁用 {readiness.get("disabledOfficialSendButtons", 0)}，'
                           f'可用 {readiness.get("sendCandidates", 0)}')
                return unconfirmed(f'猎聘文案已填入，但未找到唯一可用的发送按钮（{details}），已保留草稿，请人工核对')
            if liepin_real_traffic_appeared(state, fresh):
                return unconfirmed('填写期间会话出现当前文案或实际沟通消息，已保留草稿，请人工核对')
            matches_before = state.get('matching', 0)
            marked_locator('data-bossclaw-liepin-send').click(timeout=5000)
            deadline = time.time() + 10
            while time.time() < deadline:
                stopped = blocked()
                if stopped: return stopped
                state = snapshot()
                if not state.get('ready') or state.get('heading') != heading:
                    return unconfirmed('猎聘发送后会话已变化，请人工核对，程序不会自动重发')
                if not state.get('editorText') and state.get('matching', 0) > matches_before:
                    return {'ok': True, 'code': 0, 'sent': True, 'method': 'liepin-chat-message', 'greetingConfirmed': True}
                human_sleep(0.25, 0.2, 0.1)
            return unconfirmed('猎聘文字发送结果未确认，请人工核对，程序不会自动重发')
        except Exception:
            return unconfirmed('猎聘招呼语输入或发送异常，请人工核对，程序不会自动重发')

    def action_label(self) -> str:
        return '聊一聊'

    def missing_button_message(self) -> str:
        return '未找到「聊一聊」按钮（岗位可能已下架或已投递）'

    def already_sent_method(self) -> str:
        return 'liepin-continue-chat'

    def success_method(self) -> str:
        return 'liepin-chat'

    def after_sent(self, page) -> None:
        """收尾：关闭聊天窗口（不影响结果）。"""
        try:
            page.evaluate(JS_CLOSE_CHAT)
        except Exception:
            pass


# ============================================================
# 模块级薄壳（保持 server 调用签名不变）
# ============================================================
_COLLECTOR = LiepinCollector()


def search_jobs(query: str, city: str, pages: int = 1, os_name: str | None = None,
                criteria: dict | None = None, force: bool = False,
                config: dict | None = None) -> dict:
    """猎聘隐身搜索：搜索页 + 拦截 pc-search-job 接口 JSON + DOM 卡片兜底。"""
    return _COLLECTOR.search_jobs(query, city, pages, os_name, criteria, force, config)


def deliver(job: dict, greeting: str, os_name: str | None = None,
            send_resume_image: bool = False, send_online_resume: bool = False,
            expected: dict | None = None, resume_images: list | None = None,
            mode: str = 'auto', reply_text: str | None = None) -> dict:
    """猎聘投递：点「聊一聊」→ 输入并发送招呼语 → 确认文字消息。"""
    return _COLLECTOR.deliver(job, greeting, os_name, send_resume_image, send_online_resume,
                              expected, resume_images, mode, reply_text)


def do_login(timeout: int = 180, os_name: str | None = None) -> dict:
    """打开可见窗口扫码登录猎聘，Cookie 持久化。"""
    return _COLLECTOR.do_login(timeout, os_name)
