import { Text, View } from 'react-native';
import { useSettings, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import { SettingsAction, SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from '@getpaseo/plugin/client/ui';
import { notificationPreferences } from '../shared/settings.ts';
import type { ToggleKey } from '../shared/preferences.ts';

const summary: [ToggleKey, string, string][] = [
  ['completed', '每轮结束', '一轮回答正常结束时发送回复摘要，包含定时任务会话'],
  ['failed', '执行失败', '会话因模型或运行错误而失败时发送真实错误正文摘要'],
];

export function NotificationSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(notificationPreferences);
  const color = theme.colors.foreground;
  const muted = theme.colors.foregroundMuted;
  if (settings.status === 'loading') return <Text style={{ color }}>正在读取通知设置…</Text>;
  if (settings.status !== 'ready') return (
    // U2 (COMMON-R6 §3.1): settings rows are full rows, never inline controls inside a View.
    // The retry/reset actions keep their labels, hints and reload/reset semantics in the card body.
    <SettingsSection title="通知设置">
      <SettingsCard>
        <Text style={{ color }}>暂时无法读取通知设置，当前保存的设置会保留。</Text>
        <SettingsAction label="重新读取" actionLabel="重试" onPress={() => { void settings.reload(); }} />
        {settings.status === 'invalid' && <SettingsAction label="恢复默认设置" hint="会替换无法读取的设置" actionLabel="恢复默认" onPress={() => { void settings.reset(); }} />}
      </SettingsCard>
    </SettingsSection>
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
      <Text style={{ color: muted }}>设置只对主会话生效，不推送任何子 Agent；主会话等待跨主机或本地子任务期间不提前发送结束或无进展提醒。默认开启「始终推送到手机」：忽略桌面端在线或聚焦状态，直推原生 Paseo 手机通知，成功时桌面端不重复弹窗；关闭或直推失败时自动回退 Paseo 官方通知通道，在桌面和手机间共享。保存后直接生效。</Text>
      <SettingsCard>
        <SettingsSwitch testID="notification-enabled" label="推送通知" hint="暂停本插件的全部推送，保留下面的分类选择" value={values.enabled} onValueChange={value => toggle('enabled', value)} disabled={settings.saving} />
      </SettingsCard>
      {settings.saveError && <Text accessibilityRole="alert" style={{ color }}>设置未保存，请重新读取后再试。</Text>}
      <SettingsSection title="推送方式"><SettingsCard>
        <SettingsSwitch
          testID="notification-alwaysPushMobile"
          label="始终推送到手机"
          hint="忽略桌面端在线或聚焦状态，直接推送原生 Paseo 手机通知；开启时桌面端不重复弹窗，失败自动回退官方通道"
          value={values.alwaysPushMobile}
          onValueChange={value => toggle('alwaysPushMobile', value)}
          disabled={disabled}
        />
      </SettingsCard></SettingsSection>
      <SettingsSection title="会话"><SettingsCard>{rows(summary)}</SettingsCard></SettingsSection>
      <SettingsSection title="长时间运行"><SettingsCard>
        <SettingsSwitch testID="notification-stalled" label="无进展提醒" hint="运行中没有新输出时提醒；等待你回答期间暂停计时" value={values.stalled} onValueChange={value => toggle('stalled', value)} disabled={disabled} />
        <SettingsSelect label="无进展时间" value={String(values.stallMinutes)} options={minutes.map(value => ({ label: `${value} 分钟`, value: String(value) }))} onValueChange={value => { void settings.save({ ...values, stallMinutes: Number(value) }, settings.revision); }} disabled={disabled || !values.stalled} />
      </SettingsCard></SettingsSection>
      <SettingsSection title="手机端通知分工"><SettingsCard>
        <Text style={{ color: muted }}>提问与权限审批由 Paseo 原生通知覆盖，本插件不再重复推送。请在手机端“设置 → 通知”中：保持“事件”下的“智能体需要权限”与终端提醒（“终端等待输入”“终端命令完成”）开启；关闭“智能体已完成”与“智能体出错”，避免与本插件的摘要重复；保持“插件”下的“插件通知”开启。英文界面对应 Agent needs permission、Terminal needs input、Terminal finished、Agent finished、Agent errored、Plugin notifications。</Text>
      </SettingsCard></SettingsSection>
      <Text style={{ color: muted }}>这些开关只控制本插件的增强推送，Paseo 自身的原生通知不受它们控制。</Text>
      {/* U2: the reset action is a full settings row; it lives in its own card body, keeping the
          original hint, reset semantics and saving-disabled guard. */}
      <SettingsCard>
        <SettingsAction label="恢复默认设置" hint="启用支持的通知类型，始终推送到手机恢复开启，无进展时间恢复为20分钟" actionLabel="恢复默认" onPress={() => { void settings.reset(); }} disabled={settings.saving} />
      </SettingsCard>
    </View>
  );
}
