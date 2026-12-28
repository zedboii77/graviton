import type { Session, ToolCallItem } from '@graviton/shared';

export interface FileEdit {
  turnId: string;
  tool: ToolCallItem;
}

export interface ChangedFile {
  path: string;
  name: string;
  add: number;
  del: number;
  edits: FileEdit[];
}

function countLines(diff: string | undefined): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const line of diff?.split('\n') ?? []) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) add++;
    else if (line.startsWith('-') && !line.startsWith('--- ')) del++;
  }
  return { add, del };
}

/** Files edited in this session, with their total added and removed lines. */
export function collectChanges(session: Session | null): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const turn of session?.turns ?? []) {
    for (const tool of turn.toolCalls) {
      if (tool.kind !== 'edit' || !tool.filePath || tool.error) continue;
      if (!tool.diff && !tool.hasDiff && !tool.diffStats) continue;
      const path = tool.filePath;
      const stats = tool.diffStats ?? countLines(tool.diff);
      const file = files.get(path) ?? {
        path,
        name: path.split(/[\\/]/).pop() || path,
        add: 0,
        del: 0,
        edits: [],
      };
      file.add += stats.add;
      file.del += stats.del;
      file.edits.push({ turnId: turn.id, tool });
      files.set(path, file);
    }
  }
  return [...files.values()];
}
