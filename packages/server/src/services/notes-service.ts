import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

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

/** The note was saved from somewhere else since the caller last read it. */
export class NoteConflictError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('These notes were changed somewhere else.');
  }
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

  /**
   * Pass `baseUpdatedAt` (null for a note that did not exist yet) to refuse the save when someone
   * else wrote in the meantime. Leave it out to overwrite.
   */
  async saveNote(
    workspaceId: string,
    content: string,
    baseUpdatedAt?: number | null,
  ): Promise<SavedWorkspaceNote> {
    await fs.mkdir(this.notesDir, { recursive: true });
    const filePath = this.resolveNotePath(workspaceId);
    if (baseUpdatedAt !== undefined) {
      const current = await this.getNote(workspaceId);
      if (current.updatedAt !== baseUpdatedAt && current.content !== content) throw new NoteConflictError();
    }
    // Write beside the note and swap, so a crash never leaves half a file.
    const tmp = `${filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, content, 'utf8');
      await fs.rename(tmp, filePath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    const stat = await fs.stat(filePath);
    return {
      workspaceId,
      content,
      updatedAt: Math.round(stat.mtimeMs),
    };
  }
}
