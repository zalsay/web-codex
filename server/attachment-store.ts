import { randomBytes } from 'node:crypto';
import { mkdtemp, chmod, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { UploadedAttachment } from '../shared/protocol.js';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, MAX_MESSAGE_ATTACHMENT_BYTES } from '../shared/protocol.js';

const STORE_TTL_MS = 60 * 60 * 1000;
const MAX_STAGED_PER_SESSION = 10;
const MAX_STAGED_BYTES_PER_SESSION = 50 * 1024 * 1024;
const MAX_STAGED_BYTES_TOTAL = 512 * 1024 * 1024;

export type StagedAttachment = UploadedAttachment & { localPath: string };
type RecordEntry = StagedAttachment & { owner: string; expiresAt: number; reserved: boolean };

function fail(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

function randomId(): string { return randomBytes(24).toString('base64url'); }

/** Private, session-bound staging area. Browser input never controls a path. */
export class AttachmentStore {
  private readonly entries = new Map<string, RecordEntry>();
  private readonly pendingByOwner = new Map<string, { count: number; bytes: number }>();
  private readonly ownersPendingRemoval = new Set<string>();
  private pendingBytesTotal = 0;
  private rootPromise?: Promise<string>;
  private closed = false;

  constructor(private readonly ttlMs = STORE_TTL_MS) {}

  async put(owner: string, metadata: Omit<UploadedAttachment, 'id'>, bytes: Buffer): Promise<UploadedAttachment> {
    if (this.closed) throw fail('Attachment storage is shutting down', 503);
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_ATTACHMENT_BYTES) throw fail('Attachment must be between 1 byte and 10 MiB', 413);
    const ownerEntries = [...this.entries.values()].filter((entry) => entry.owner === owner);
    const ownerPending = this.pendingByOwner.get(owner) ?? { count: 0, bytes: 0 };
    const ownerBytes = ownerEntries.reduce((sum, entry) => sum + entry.size, 0);
    const totalBytes = [...this.entries.values()].reduce((sum, entry) => sum + entry.size, 0);
    if (ownerEntries.length + ownerPending.count >= MAX_STAGED_PER_SESSION || ownerBytes + ownerPending.bytes + bytes.byteLength > MAX_STAGED_BYTES_PER_SESSION || totalBytes + this.pendingBytesTotal + bytes.byteLength > MAX_STAGED_BYTES_TOTAL) {
      throw fail('Attachment staging capacity reached; remove an attachment and try again', 429);
    }

    const id = randomId();
    ownerPending.count += 1;
    ownerPending.bytes += bytes.byteLength;
    this.pendingByOwner.set(owner, ownerPending);
    this.pendingBytesTotal += bytes.byteLength;
    try {
      const root = await this.root();
      const localPath = path.join(root, id);
      await writeFile(localPath, bytes, { flag: 'wx', mode: 0o600 });
      if (this.closed || this.ownersPendingRemoval.has(owner)) {
        await this.unlinkQuietly(localPath);
        throw fail(this.closed ? 'Attachment storage is shutting down' : 'Session expired during upload', this.closed ? 503 : 401);
      }
      const entry: RecordEntry = { ...metadata, id, localPath, owner, expiresAt: Date.now() + this.ttlMs, reserved: false };
      this.entries.set(id, entry);
      return this.publicEntry(entry);
    } finally {
      ownerPending.count -= 1;
      ownerPending.bytes -= bytes.byteLength;
      this.pendingBytesTotal -= bytes.byteLength;
      if (!ownerPending.count) {
        this.pendingByOwner.delete(owner);
        if (this.ownersPendingRemoval.has(owner) && ![...this.entries.values()].some((entry) => entry.owner === owner)) this.ownersPendingRemoval.delete(owner);
      }
    }
  }

  reserve(owner: string, ids: unknown): StagedAttachment[] {
    if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS_PER_MESSAGE || ids.some((id) => typeof id !== 'string')) {
      throw fail('attachmentIds must contain at most 5 attachment IDs', 400);
    }
    if (new Set(ids).size !== ids.length) throw fail('attachmentIds must not contain duplicates', 400);
    const selected = (ids as string[]).map((id) => {
      const entry = this.entries.get(id);
      if (!entry || entry.expiresAt <= Date.now() || entry.owner !== owner) throw fail('Attachment not found or expired', 404);
      if (entry.reserved) throw fail('Attachment is already being sent', 409);
      return entry;
    });
    const total = selected.reduce((sum, entry) => sum + entry.size, 0);
    if (total > MAX_MESSAGE_ATTACHMENT_BYTES) throw fail('Attachments exceed the 25 MiB per-message limit', 413);
    for (const entry of selected) entry.reserved = true;
    return selected.map(({ owner: _owner, expiresAt: _expiresAt, reserved: _reserved, ...entry }) => ({ ...entry }));
  }

  async release(owner: string, ids: string[]): Promise<void> {
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry?.owner !== owner) continue;
      entry.reserved = false;
      if (this.ownersPendingRemoval.has(owner)) {
        this.entries.delete(id);
        await this.unlinkQuietly(entry.localPath);
      }
    }
    if (!(this.pendingByOwner.get(owner)?.count) && ![...this.entries.values()].some((entry) => entry.owner === owner)) this.ownersPendingRemoval.delete(owner);
  }

  async commit(owner: string, ids: string[]): Promise<void> {
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry || entry.owner !== owner) continue;
      this.entries.delete(id);
      await this.unlinkQuietly(entry.localPath);
    }
    if (!(this.pendingByOwner.get(owner)?.count) && ![...this.entries.values()].some((entry) => entry.owner === owner)) this.ownersPendingRemoval.delete(owner);
  }

  async remove(owner: string, id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.owner !== owner || entry.expiresAt <= Date.now()) throw fail('Attachment not found or expired', 404);
    if (entry.reserved) throw fail('Attachment is currently being sent', 409);
    this.entries.delete(id);
    await this.unlinkQuietly(entry.localPath);
  }

  async removeOwner(owner: string): Promise<void> {
    this.ownersPendingRemoval.add(owner);
    for (const [id, entry] of this.entries) {
      if (entry.owner !== owner || entry.reserved) continue;
      this.entries.delete(id);
      await this.unlinkQuietly(entry.localPath);
    }
    if (!(this.pendingByOwner.get(owner)?.count) && ![...this.entries.values()].some((entry) => entry.owner === owner)) this.ownersPendingRemoval.delete(owner);
  }

  async prune(): Promise<void> {
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt > now || entry.reserved) continue;
      this.entries.delete(id);
      await this.unlinkQuietly(entry.localPath);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.entries.values()) await this.unlinkQuietly(entry.localPath);
    this.entries.clear();
    if (this.rootPromise) {
      try {
        const root = await this.rootPromise;
        const { rm } = await import('node:fs/promises');
        await rm(root, { recursive: true, force: true });
      } catch { /* Best-effort cleanup of this process's private directory only. */ }
      this.rootPromise = undefined;
    }
  }

  private publicEntry(entry: RecordEntry): UploadedAttachment {
    const { id, name, size, mimeType, kind } = entry;
    return { id, name, size, mimeType, kind };
  }

  private root(): Promise<string> {
    this.rootPromise ??= mkdtemp(path.join(os.tmpdir(), 'mac-chat-uploads-')).then(async (directory) => {
      await chmod(directory, 0o700);
      return directory;
    });
    return this.rootPromise;
  }

  private async unlinkQuietly(file: string): Promise<void> {
    try { await unlink(file); } catch { /* The private directory is removed at close. */ }
  }
}

export const ATTACHMENT_TTL_MS = STORE_TTL_MS;
