import assert from 'node:assert/strict';
import test from 'node:test';

import { latestReply, latestOutput, notificationBody, plainPreview, taskLabel } from '../server/content.ts';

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

test('task labels match whole Latin words, not substrings', () => {
  assert.equal(taskLabel('已更新到 latest 版本'), '');
  assert.equal(taskLabel('a protest against the plan'), '');
  assert.equal(taskLabel('latest contest results'), '');
  assert.equal(taskLabel('run the test suite'), '测试任务');
  assert.equal(taskLabel('tests passed'), '测试任务');
  assert.equal(taskLabel('building the image'), '构建任务');
  assert.equal(taskLabel('deployment finished'), '部署任务');
  assert.equal(taskLabel('release notes published'), '发布任务');
  assert.equal(taskLabel('scheduled job ran'), '定时任务');
  assert.equal(taskLabel('crontab updated'), '定时任务');
});

test('task labels keep Chinese substring matching and priority order', () => {
  assert.equal(taskLabel('部署完成'), '部署任务');
  assert.equal(taskLabel('发布成功'), '发布任务');
  assert.equal(taskLabel('定时任务已执行'), '定时任务');
  assert.equal(taskLabel('构建通过'), '构建任务');
  assert.equal(taskLabel('测试全部通过'), '测试任务');
  assert.equal(taskLabel('部署并测试'), '部署任务');
  assert.equal(taskLabel('普通会话回复'), '');
});
