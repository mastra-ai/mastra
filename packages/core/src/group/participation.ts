import type { Conversation } from './conversation';
const EVERYONE = new Set(['everyone', 'all', 'here']);
export function mentioned(text: string, members: string[], self?: string) {
  const handles = Array.from(text.matchAll(/(?:^|[^\w@])@([a-z][a-z0-9_-]*)/gi), m => m[1]!.toLowerCase());
  const expanded = handles.flatMap(h => (EVERYONE.has(h) ? members : [h]));
  return [...new Set(expanded)].filter(h => h !== self && members.includes(h));
}

export function recipients(room: Conversation, content: string) {
  const handles = mentioned(content, room.members);
  if (!handles.length) {
    // Plain names ("writer starts", "everyone respond") address members too.
    const words = new Set(content.toLowerCase().match(/[a-z][a-z0-9_-]*/g) ?? []);
    handles.push(...room.members.filter(m => words.has(m) || [...EVERYONE].some(w => words.has(w))));
  }
  if (!handles.length) {
    // Unaddressed messages continue with the last agent who spoke, else the first non-observer.
    const last = room.messages.findLast(m => m.role === 'agent' && room.members.includes(m.sender))?.sender;
    const fallback = last ?? room.members.find(m => room.participation(m) === 'mention');
    if (fallback) handles.push(fallback);
  }
  return handles;
}
