// 远程岗位语义判定 —— **唯一权威**
//
// ===== 为什么需要它（2026-12-08 平台实测）=====
// BOSS / 猎聘 / 智联 三平台的搜索筛选面板**都没有「远程」维度**（BOSS 全量城市表 407 城 + 373 区级
// 节点零「远程」；猎聘/智联面板只有城市/薪资/学历/经验/规模等）。所以「远程」只能靠
// **关键词召回 + 入库语义判定**，不能走城市码（臆造码值违反「不臆造码」原则）。
//
// 而远程岗的 `location` 字段 = **公司注册地**（宁波、深圳、乌鲁木齐…），对远程语义毫无指示性
// → 「这个岗位是不是远程」只能从 标题 / 卡片文本 / JD 正文 判断。
//
// ===== 判定口径（由实采数据定）=====
// BOSS 搜「远程java」的结果分布：远程**兼职/项目制** ≈ 50%、**「远程面试」陷阱** ≈ 20%、
// 真全职远程少数。「远程面试」= 面试环节线上进行、实际坐班 → 必须与「远程办公」区分，
// 否则会被「远程」关键词误召回并混进队列。
//
//   · REMOTE_WORK_RE：远程**办公**信号（工作方式层面的表述）
//   · REMOTE_INTERVIEW_RE：远程**面试**信号（招聘流程层面，不是工作方式）
//   · isRemoteWork()：有办公信号，且「远程」的出现不是仅指面试

/** 「远程」作为目标城市维度的特殊取值（与襄阳/武汉并列，填入即开启远程搜索） */
export const REMOTE_LOCATION = '远程';

/** 远程办公信号：工作方式层面的表述 */
const REMOTE_WORK_RE = /远程办公|远程工作|全远程|纯远程|远程全职|远程兼职|居家办公|在家办公|居家工作|可远程|支持远程|全国远程|远程岗|远程制|完全远程|100%\s*远程|远程(?:开发|工程师|工作|岗|职位)/;

/** 远程面试信号：仅招聘流程远程、不代表工作方式远程 */
const REMOTE_INTERVIEW_RE = /远程面试|视频面试|线上面试|电话面试|网络面试/;

/** 「远程」二字任意出现（用于识别「仅面试远程」的排除场景） */
const REMOTE_WORD_RE = /远程/;

/**
 * 该岗位是否为**远程办公**岗。
 *
 * 规则：
 *   1. 无任何「远程/居家」字样 → 不是远程（false）
 *   2. 有远程**办公**信号 → 是远程（true）——哪怕同时写了「远程面试」
 *      （如「Java（远程办公），远程面试」：办公信号在，成立）
 *   3. 「远程」**只**出现在面试语境（如「Java开发-远程面试」「远程视频面试」）→ 不是远程（false）
 *
 * @param texts 参与判定的文本片段（标题 / 卡片文本 / JD 正文），任一命中即计入
 */
export function isRemoteWork(...texts: Array<string | null | undefined>): boolean {
  const joined = texts.filter((t) => t != null).map((t) => String(t)).join('\n');
  if (!joined) return false;
  if (REMOTE_WORK_RE.test(joined)) return true;
  if (!REMOTE_WORD_RE.test(joined) && !/居家|在家/.test(joined)) return false;
  // 有「远程/居家」字样但未命中办公信号：若「远程」只出现在面试语境 → 判坐班
  // （把面试语境的片段剔除后，不再含任何远程/居家字样 → 仅面试远程）
  const withoutInterview = joined
    .split(/\n|[，。；;、|｜,（）()【】\[\]]/)
    .filter((seg) => seg && !REMOTE_INTERVIEW_RE.test(seg))
    .join('\n');
  return REMOTE_WORD_RE.test(withoutInterview) || /居家|在家/.test(withoutInterview);
}

/**
 * 目标城市取值是否为「远程」。
 * 容忍常见写法：远程 / 远程办公 / 远程岗（归一化后比较；大小写不敏感）。
 */
export function isRemoteLocation(location: unknown): boolean {
  const v = String(location ?? '').trim().toLowerCase();
  return v === REMOTE_LOCATION || /^远程(办公|岗|职位|工作)?$/.test(v);
}

/** 归一化为规范取值「远程」（用于写入队列的 location 字段，保证任务卡与断点键稳定） */
export function normalizeRemoteLocation(location: unknown): string {
  return isRemoteLocation(location) ? REMOTE_LOCATION : String(location ?? '');
}

/**
 * 远程搜索关键词：给原关键词加「远程」前缀。
 * 平台无远程筛选维度，只能靠关键词召回（见文件头）。前缀而非后缀：实测「远程java」
 * 比「java远程」在 BOSS 召回更准（标题多为「远程xxx」形态）。
 */
export function remoteSearchKeyword(keyword: string): string {
  const k = String(keyword || '').trim();
  if (!k) return REMOTE_LOCATION;
  return /远程|居家|在家/.test(k) ? k : `${REMOTE_LOCATION}${k}`;
}
