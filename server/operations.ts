export function currentTurnItems<T extends { type: string }>(items: readonly T[]): T[] {
  const boundary = items.findLastIndex(item => item.type === 'user_message');
  return items.slice(boundary < 0 ? 0 : boundary + 1).filter(item => item.type !== 'plugin');
}
