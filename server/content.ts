import { currentTurnItems } from './operations.ts';

export type NotificationRequest = { id: string; kind: string; label?: string; preview?: string };
type TimelineContent = { type: string; text?: unknown; detail?: unknown };
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

/** Keep notification payloads small and readable without changing the source conversation. */
export function plainPreview(value: string, limit = 360): string {
  const plain = value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g, '')
    .replace(/^\s*```[^\n]*$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, '')
    .replace(/[`*]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const points = [...plain];
  return points.length <= limit ? plain : points.slice(0, limit - 1).join('') + '…';
}

/** Requests are built by this plugin; the preview string is the only content source. */
export function requestPreview(request: NotificationRequest): string {
  return text(request.preview);
}

/** The newest user message is the boundary; previous turns must never supply a result. */
export function latestReply(items: readonly TimelineContent[]): string {
  return text(currentTurnItems(items).findLast(item => item.type === 'assistant_message' && text(item.text))?.text);
}

export function latestOutput(items: readonly TimelineContent[]): string {
  for (const item of currentTurnItems(items).toReversed()) {
    if (item.type === 'assistant_message' && text(item.text)) return text(item.text);
    const detail = record(item.detail);
    if (item.type === 'tool_call' && detail.type === 'shell' && text(detail.command)) return `最近操作：${text(detail.command)}`;
  }
  return '';
}

const TASK_LABELS: readonly (readonly [RegExp, string])[] = [
  [/部署|\bdeploy\w*/i, '部署任务'],
  [/发布|\brelease\w*/i, '发布任务'],
  [/定时|\bschedule\w*|\bcron\w*/i, '定时任务'],
  [/构建|\bbuild\w*/i, '构建任务'],
  [/测试|\btest\w*/i, '测试任务'],
];

/**
 * Latin keywords match from a word boundary only, so ordinary words such as "latest"
 * (contains "test") or "protest" no longer mislabel a completion. Chinese keywords keep
 * substring matching because Chinese text has no word boundaries.
 */
export function taskLabel(source: string): string {
  for (const [pattern, label] of TASK_LABELS) if (pattern.test(source)) return label;
  return '';
}

export function notificationBody(agentTitle: string | null, request: NotificationRequest): string {
  const fallback: Record<string, string> = {
    finished: '本轮回答已结束，暂无可用的回复内容。',
    error: '本轮执行失败，暂无可用的错误详情。',
    stalled: `${request.label || '20 分钟'}没有新输出。`,
  };
  const preview = plainPreview(requestPreview(request)) || fallback[request.kind] || '会话状态已更新。';
  const prefix = plainPreview(agentTitle || '会话', 60);
  return plainPreview(`${prefix}：${preview}`);
}
