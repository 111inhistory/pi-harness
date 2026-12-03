import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

/** Nested SDK calls share the assistant entry of the top-level call. */
export function toolCallEntryId(manager: ExtensionContext['sessionManager'], toolCallId: string): string | undefined {
  const rootCallId = toolCallId.split('/', 1)[0];
  for (let cursor = manager.getLeafId(); cursor !== null;) {
    const entry = manager.getEntry(cursor);
    if (entry === undefined) break;
    if (entry.type === 'message' && entry.message.role === 'assistant' && entry.message.content.some(block =>
      block.type === 'toolCall' && (block.id === toolCallId || block.id === rootCallId))) return entry.id;
    if (entry.type === 'message' && entry.message.role === 'user') break;
    cursor = entry.parentId;
  }
  return undefined;
}
