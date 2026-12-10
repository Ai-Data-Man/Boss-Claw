// engineRouting.ts —— 「投递走哪条引擎通道」的唯一判据（2026-12-08）
//
// 背景（队列删除与隐身投递路由修复，B 组）：引擎选择此前散落三处且口径不一——
//   · 采集分派（Workbench startCollect）看 `camoufox.enabled`（设置页切 engineMode 时联动翻转）；
//   · 投递分派（Workbench runNext）却看 `camoufox.enabled && camoufox.prefer`，
//     而 prefer 是 Camoufox 设置卡里的独立小开关、不随 engineMode 翻转——
//     用户切到隐身引擎后采集走隐身、投递仍回落 webview，表现为「切换引擎没生效」。
// 这里把判据收口成一处：
//   enabled = 引擎功能开关（内核装没装/开没开）；prefer = 遗留的「优先隐身通道」开关；
//   engineMode === 'camoufox' = 用户显式把整机引擎切到 Camoufox。
//   三者任一「显式要求隐身」成立（prefer 或 engineMode=camoufox）且 enabled 才走隐身投递。
//   engineMode='cloak' 不算：Settings 已声明 CloakBrowser 支持采集、不支持投递。
import type { AppConfig } from './types';

/** 投递是否优先走 Camoufox 隐身通道（BOSS 与非 BOSS 平台同判据） */
export function shouldPreferStealthChannel(config: Pick<AppConfig, 'engineMode' | 'camoufox'> | null | undefined): boolean {
  const cfx = config?.camoufox;
  if (!cfx?.enabled) return false;
  return Boolean(cfx.prefer) || config?.engineMode === 'camoufox';
}

/**
 * 「查看岗位」走哪条引擎通道（2026-12-10 reopen）——与投递判据**分开**：
 * 查看是只读动作，没有「投递优先隐身」的历史包袱，语义就是「跟当前设定的引擎走」。
 *   · engineMode='camoufox'（用户显式切引擎）→ stealth（Camoufox 查看会话，免登录）；
 *   · engineMode='cloak' → cloak（工作台 CloakView 新标签）；
 *   · camoufox.enabled && prefer（遗留偏好开关）→ stealth；
 *   · 其余 → webview（工作台内置浏览器新标签）。
 * stealth 的显式 engineMode 不再看 enabled（用户已切引擎，「未就绪」要如实报错而不是静默换引擎）。
 */
export type ViewChannel = 'stealth' | 'cloak' | 'webview';
export function viewChannelFor(config: Pick<AppConfig, 'engineMode' | 'camoufox'> | null | undefined): ViewChannel {
  if (config?.engineMode === 'camoufox') return 'stealth';
  if (config?.engineMode === 'cloak') return 'cloak';
  if (config?.camoufox?.enabled && config.camoufox.prefer) return 'stealth';
  return 'webview';
}
