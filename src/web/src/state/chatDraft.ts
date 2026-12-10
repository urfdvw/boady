/**
 * The chat box's unsent text, per project, outside React: only open tabs are mounted, so
 * switching to another tab unmounted the Chat tab and dropped what was typed (review
 * 2026-12-07 round 3 #6). Kept until it is sent or the user clears the box; not across a
 * page reload.
 */
const drafts = new Map<string, string>();

export const chatDraft = (projectId: string | undefined): string => (projectId ? (drafts.get(projectId) ?? "") : "");

export function setChatDraft(projectId: string | undefined, text: string): void {
  if (!projectId) return;
  if (text) drafts.set(projectId, text);
  else drafts.delete(projectId);
}
