import type { PluginClientContext } from '@getpaseo/plugin/client';
import { NotificationSettings } from './client/notifications.tsx';

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addSettingsScreen({ id: 'notifications', title: '会话消息提醒', icon: 'Bell', Component: NotificationSettings });
  const removeCommand = client.addCommandCenterItem({
    id: 'notification-settings', title: '通知设置', icon: 'Bell', context: 'global',
    keywords: ['通知', '提醒', '推送', 'notifications'],
    onSelect: ({ openSettings }) => openSettings('notifications'),
  });
  return () => { removeCommand(); removeScreen(); };
}
