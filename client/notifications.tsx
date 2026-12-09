import { Text, View } from 'react-native';
import { useSettings, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import { SettingsAction, SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from '@getpaseo/plugin/client/ui';
import { notificationPreferences } from '../shared/settings.ts';
import type { ToggleKey } from '../shared/preferences.ts';

const conversation: [ToggleKey, string, string][] = [
  ['questions', '提问', '会话有问题等你回答时提醒'],
  ['approvals', '确认请求', '需要批准操作、计划或模式切换时提醒'],
  ['completed', '每轮结束', '一轮回答正常结束时提醒，包含定时任务会话'],
  ['failed', '执行失败', '会话因模型或运行错误而失败时提醒'],
];

export function NotificationSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(notificationPreferences);
  const color = theme.colors.foreground;
  const muted = theme.colors.foregroundMuted;
  if (settings.status === 'loading') return <Text style={{ color }}>正在读取通知设置…</Text>;
  if (settings.status !== 'ready') return (
    <View style={{ gap: 16 }}>
      <Text style={{ color }}>暂时无法读取通知设置，当前保存的设置会保留。</Text>
      <SettingsAction label="重新读取" actionLabel="重试" onPress={() => { void settings.reload(); }} />
      {settings.status === 'invalid' && <SettingsAction label="恢复默认设置" hint="会替换无法读取的设置" actionLabel="恢复默认" onPress={() => { void settings.reset(); }} />}
    </View>
  );
  const values = settings.values;
  const disabled = settings.saving || !values.enabled;
  const toggle = (key: ToggleKey, value: boolean) => { void settings.save({ ...values, [key]: value }, settings.revision); };
  const rows = (items: [ToggleKey, string, string][]) => items.map(([key, label, hint]) => (
    <SettingsSwitch key={key} testID={`notification-${key}`} label={label} hint={hint} value={values[key]} onValueChange={value => toggle(key, value)} disabled={disabled} />
  ));
  const minutes = [...new Set([5, 10, 20, 30, 60, 120, values.stallMinutes])].sort((a, b) => a - b);
  return (
    <View style={{ gap: 24, paddingBottom: 24 }}>
      <Text style={{ color: muted }}>设置只对主会话生效，不推送任何子 Agent；主会话等待跨主机或本地子任务期间不提前发送结束或无进展提醒。在桌面和手机间共享，保存后直接生效。</Text>
      <SettingsCard>
        <SettingsSwitch testID="notification-enabled" label="推送通知" hint="暂停本插件的全部推送，保留下面的分类选择" value={values.enabled} onValueChange={value => toggle('enabled', value)} disabled={settings.saving} />
      </SettingsCard>
      {settings.saveError && <Text accessibilityRole="alert" style={{ color }}>设置未保存，请重新读取后再试。</Text>}
      <SettingsSection title="会话"><SettingsCard>{rows(conversation)}</SettingsCard></SettingsSection>
      <SettingsSection title="长时间运行"><SettingsCard>
        <SettingsSwitch testID="notification-stalled" label="无进展提醒" hint="运行中没有新输出时提醒；等待你回答期间暂停计时" value={values.stalled} onValueChange={value => toggle('stalled', value)} disabled={disabled} />
        <SettingsSelect label="无进展时间" value={String(values.stallMinutes)} options={minutes.map(value => ({ label: `${value} 分钟`, value: String(value) }))} onValueChange={value => { void settings.save({ ...values, stallMinutes: Number(value) }, settings.revision); }} disabled={disabled || !values.stalled} />
      </SettingsCard></SettingsSection>
      <Text style={{ color: muted }}>这些开关控制本插件的增强推送。Paseo 自身的原生通知不受这些开关控制。离线监控未启用。</Text>
      <SettingsAction label="恢复默认设置" hint="启用支持的通知类型，无进展时间恢复为20分钟" actionLabel="恢复默认" onPress={() => { void settings.reset(); }} disabled={settings.saving} />
    </View>
  );
}
