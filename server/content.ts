import { currentTurnItems } from './operations.ts';

export type NotificationRequest = {
  id: string; kind: string; label?: string; preview?: string;
  title?: string; description?: string; input?: unknown; detail?: unknown; metadata?: unknown;
};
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

export function requestPreview(request: NotificationRequest): string {
  if (text(request.preview)) return request.preview!;
  const input = record(request.input);
  const detail = record(request.detail);
  if (request.kind === 'question') {
    const questions = Array.isArray(input.questions) ? input.questions : [];
    const prompts = questions.map(value => {
      const question = record(value);
      return text(question.question) || text(question.prompt) || text(question.title);
    }).filter(Boolean);
    if (prompts.length) return prompts.join('；');
    const prompt = text(input.question) || text(input.prompt);
    if (prompt) return prompt;
  }
  const action = detail.type === 'shell' ? text(detail.command)
    : ['read', 'edit', 'write'].includes(String(detail.type)) ? text(detail.filePath)
    : ['plan', 'plain_text'].includes(String(detail.type)) ? text(detail.text) : '';
  const command = action || text(input.command) || text(input.cmd);
  const description = text(request.description) || text(input.justification);
  return [command, description].filter(Boolean).join('；') || text(request.title);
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

export function notificationBody(agentTitle: string | null, request: NotificationRequest): string {
  const fallback: Record<string, string> = {
    question: '有问题等待回答。', tool: '有操作等待确认。', plan: '有方案等待确认。', mode: '有模式切换等待确认。',
    finished: '本轮回答已结束，暂无可用的回复内容。', error: '本轮执行失败，暂无可用的错误详情。',
    stalled: `${request.label || '20 分钟'}没有新输出。`,
  };
  const preview = plainPreview(requestPreview(request)) || fallback[request.kind] || '有请求等待确认。';
  const prefix = plainPreview(agentTitle || '会话', 60);
  return plainPreview(`${prefix}：${preview}`);
}
