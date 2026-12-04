// src/lib/bossclaw/aiRoute.ts —— AI 来源路由（外部 Agent 接管，2026-12）
// ---------------------------------------------------------------------------
// 现状（llm.ts::callModel）只有一条路由：有 Key 直连、无 Key 转代答；跟聊与定制简历更是在
// 入口处无 Key 即本地回落，配置了 Key 的用户完全用不上外部通道。「接管」模式要让跟聊回复
// 与定制简历在有无 Key 时都改由外部 Agent 生成，其余高频判断（岗位分析、画像）不移交。
//
// 路由判定的唯一入口在本文件；调用方不自行读 config.jobAiMode 分流（唯一读取点，防散落）。
// Key 判定**只看本次生成实际使用的那份模型快照**（F58）：定制简历/跟聊的调用方可能传入与
// 设置 store 现值不一致的模型（批量闭包捕获启动时的模型），若这里另读 store 会选错来源。

import type { AppConfig } from './types';
import { useSettingsStore } from '../../store/useSettingsStore';
import { agentModeEpoch, invalidateAgentAnswers } from './agentAnswer';

/** 路由管辖的四类业务域：跟聊回复与定制简历可被接管；岗位分析与画像只处理「无 Key 直接本地」。 */
export type AiDomain = 'chat-reply' | 'tailor' | 'job-analysis' | 'profile';
/** 生成来源：key=直连模型；external=代答队列（外部 Agent）；local=本地规则；agent=既有无 Key 代答链。 */
export type AiRoute = 'key' | 'external' | 'local' | 'agent';

/**
 * 纯函数：按业务域、模式、实际使用的模型给出来源。非法模式值按 api 处理（fail-safe）。
 * Key 判定只看传入 model（本次生成实际使用的那份快照，F58），不读设置 store。
 */
export function resolveAiRoute(
  domain: AiDomain,
  mode: AppConfig['jobAiMode'],
  model: Pick<AppConfig['model'], 'apiKey'> | null | undefined,
): AiRoute {
  const external = mode === 'external';
  const hasKey = Boolean(String(model?.apiKey || '').trim());
  if (domain === 'chat-reply' || domain === 'tailor') return external ? 'external' : hasKey ? 'key' : 'local';
  if (external && !hasKey) return 'local';
  return hasKey ? 'key' : 'agent';
}

/** 读取点：模式统一从设置 store 取当前值；Key 判定用调用实际使用的模型快照（F58）。 */
export function currentAiRoute(domain: AiDomain, model: Pick<AppConfig['model'], 'apiKey'> | null | undefined): AiRoute {
  const mode = useSettingsStore.getState().config?.jobAiMode;
  return resolveAiRoute(domain, mode, model);
}

/**
 * 应用启动时调用一次（main.tsx）：订阅设置 store，`jobAiMode` 变化 → 作废在途的求职代答任务。
 * 作废只针对带 modeEpoch 的任务：不带该字段的既有代答任务（无 Key 的模拟面试等共用同一队列，F57）
 * 保持在途，不受求职模式切换影响。任何改写 `jobAiMode` 的途径（合法途径只有 OpenClaw 页开关）
 * 都会触发本订阅——这是「外部不可经 patchConfig 改模式」之外的第二道兜底。
 */
export function installAiModeGuard(): void {
  let prev = useSettingsStore.getState().config?.jobAiMode;
  useSettingsStore.subscribe((state) => {
    const next = state.config?.jobAiMode;
    if (next === prev) return;
    prev = next;
    invalidateAgentAnswers('AI 来源模式已切换，在途任务作废');
  });
}

// 供回归脚本核对的导出（模式代数由 agentAnswer 持有）
export { agentModeEpoch };
