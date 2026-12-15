import assert from 'node:assert/strict';
import test from 'node:test';

import { latestReply, latestOutput, notificationBody, plainPreview } from '../server/content.ts';

test('error summaries keep the real error text and truncate to a bounded length', () => {
  const message = `provider crashed: ${'详细错误内容'.repeat(200)}`;
  const preview = plainPreview(message, 300);
  assert.ok(preview.length <= 300);
  assert.ok(preview.startsWith('provider crashed'));
  assert.ok(preview.endsWith('…'));

  const body = notificationBody('修复任务', { id: 'turn:1:eabc', kind: 'error', preview });
  assert.ok(body.length <= 360);
  assert.ok(body.includes('provider crashed'));
  assert.ok(body.includes('修复任务'));
});

test('stalled and finished fallbacks stay informative without a preview', () => {
  assert.ok(notificationBody(null, { id: 's', kind: 'stalled', label: '30 分钟' }).includes('30 分钟没有新输出'));
  assert.ok(notificationBody(null, { id: 'f', kind: 'finished' }).includes('本轮回答已结束'));
  assert.ok(notificationBody(null, { id: 'e', kind: 'error' }).includes('本轮执行失败'));
});

test('plainPreview strips markdown and control characters', () => {
  assert.equal(plainPreview('# 标题\n**重点** 与 `代码`\u0007'), '标题 重点 与 代码');
  assert.equal(plainPreview('[链接](https://example.com)'), '链接');
});

test('latestReply never crosses the newest user message boundary', () => {
  const items = [
    { type: 'assistant_message', text: '上一轮的回复' },
    { type: 'user_message', text: '新问题' },
    { type: 'assistant_message', text: '本轮的回复' },
  ];
  assert.equal(latestReply(items), '本轮的回复');
  assert.equal(latestReply([{ type: 'user_message', text: '新问题' }]), '');
});

test('latestOutput falls back to the newest shell operation', () => {
  const items = [
    { type: 'user_message', text: '跑一下' },
    { type: 'tool_call', detail: { type: 'shell', command: 'npm test' } },
  ];
  assert.equal(latestOutput(items), '最近操作：npm test');
});
