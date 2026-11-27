import fs from 'node:fs/promises';
import path from 'node:path';

export interface WorkspaceNote {
  workspaceId: string;
  content: string;
  updatedAt: number | null;
}

export interface SavedWorkspaceNote {
  workspaceId: string;
  content: string;
  updatedAt: number;
}

export class NotesService {
  private readonly notesDir: string;

  constructor(dataDir: string) {
    this.notesDir = path.join(path.resolve(dataDir), 'notes');
  }

  private resolveNotePath(workspaceId: string): string {
    const safeId = workspaceId.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!safeId) {
      throw new Error('Invalid workspaceId');
    }
    const candidate = path.resolve(this.notesDir, `${safeId}.md`);
    if (!candidate.startsWith(this.notesDir + path.sep)) {
      throw new Error('Invalid note path');
    }
    return candidate;
  }

  async getNote(workspaceId: string): Promise<WorkspaceNote> {
    const filePath = this.resolveNotePath(workspaceId);
    try {
      const [content, stat] = await Promise.all([
        fs.readFile(filePath, 'utf8'),
        fs.stat(filePath),
      ]);
      return {
        workspaceId,
        content,
        updatedAt: Math.round(stat.mtimeMs),
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return {
          workspaceId,
          content: '',
          updatedAt: null,
        };
      }
      throw err;
    }
  }

  async saveNote(workspaceId: string, content: string): Promise<SavedWorkspaceNote> {
    await fs.mkdir(this.notesDir, { recursive: true });
    const filePath = this.resolveNotePath(workspaceId);
    await fs.writeFile(filePath, content, 'utf8');
    const stat = await fs.stat(filePath);
    return {
      workspaceId,
      content,
      updatedAt: Math.round(stat.mtimeMs),
    };
  }
}
