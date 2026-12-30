import crypto from 'node:crypto';
import { MAX_DOC_BLOCKS, MAX_DOC_EXPORT_CHARS } from './docGenerator.ts';

const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 2000;
const MAX_RECENT_ITEMS = 15;
const MAX_SESSION_ITEMS = 50;

export interface TextSnippet {
  id: string;
  label: string;
  text: string;
  createdAt: number;
}

export interface SelectionEntry extends TextSnippet {
  selected: boolean;
}

export interface DocSelectionSession {
  selecting: boolean;
  items: SelectionEntry[];
  controlMessageId?: number;
  updatedAt: number;
}

function makeSnippetId(): string {
  return crypto.randomBytes(5).toString('base64url');
}

function buildAutoLabel(text: string, customLabel?: string): string {
  const clean = (customLabel?.trim() || text.replace(/\s+/g, ' ').trim()).slice(0, 48);
  return clean || 'نص';
}

class DocSessionManager {
  private readonly sessions = new Map<string, DocSelectionSession>();
  private readonly recentByUser = new Map<string, TextSnippet[]>();

  private pruneMap<T extends { updatedAt: number }>(map: Map<string, T>): void {
    const now = Date.now();
    for (const [k, v] of map.entries()) {
      if (now - v.updatedAt > SESSION_TTL_MS) {
        map.delete(k);
      }
    }
    while (map.size > MAX_SESSIONS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  private pruneRecent(userKey: string): TextSnippet[] {
    const now = Date.now();
    const list = (this.recentByUser.get(userKey) ?? []).filter(
      (item) => now - item.createdAt <= SESSION_TTL_MS
    );
    if (list.length === 0) {
      this.recentByUser.delete(userKey);
      return [];
    }
    this.recentByUser.set(userKey, list);
    return list;
  }

  public makeUserKey(chatId: number, userId?: number): string {
    return `${chatId}:${userId ?? chatId}`;
  }

  public rememberRecentText(userKey: string, text: string, customLabel?: string): TextSnippet {
    const trimmed = text.trim();
    const snippet: TextSnippet = {
      id: makeSnippetId(),
      label: buildAutoLabel(trimmed, customLabel),
      text: trimmed.slice(0, MAX_DOC_EXPORT_CHARS),
      createdAt: Date.now(),
    };
    const existing = this.pruneRecent(userKey);
    existing.unshift(snippet);
    if (existing.length > MAX_RECENT_ITEMS) {
      existing.length = MAX_RECENT_ITEMS;
    }
    this.recentByUser.set(userKey, existing);
    while (this.recentByUser.size > MAX_SESSIONS) {
      const oldestKey = this.recentByUser.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentByUser.delete(oldestKey);
    }
    return snippet;
  }

  public getRecentById(userKey: string, id: string): TextSnippet | null {
    const list = this.pruneRecent(userKey);
    return list.find((it) => it.id === id) ?? null;
  }

  public getSession(userKey: string): DocSelectionSession | null {
    const s = this.sessions.get(userKey);
    if (!s) return null;
    if (Date.now() - s.updatedAt > SESSION_TTL_MS) {
      this.sessions.delete(userKey);
      return null;
    }
    return s;
  }

  private ensureSession(userKey: string): DocSelectionSession {
    this.pruneMap(this.sessions);
    let session = this.getSession(userKey);
    if (!session) {
      session = {
        selecting: false,
        items: [],
        updatedAt: Date.now(),
      };
    }
    session.updatedAt = Date.now();
    this.sessions.set(userKey, session);
    return session;
  }

  public isSelecting(userKey: string): boolean {
    return this.getSession(userKey)?.selecting === true;
  }

  public setControlMessageId(userKey: string, messageId: number): void {
    const session = this.ensureSession(userKey);
    session.controlMessageId = messageId;
  }

  /**
   * Enter interactive selection mode, pre-populating any recently captured/extracted texts
   * (unchecked unless already in session) so users can toggle them straight away.
   */
  public startSelection(userKey: string): DocSelectionSession {
    const session = this.ensureSession(userKey);
    session.selecting = true;
    const recent = this.pruneRecent(userKey);
    const existingIds = new Set(session.items.map((it) => it.id));
    for (const r of [...recent].reverse()) {
      if (session.items.length >= MAX_SESSION_ITEMS) break;
      if (!existingIds.has(r.id)) {
        session.items.push({ ...r, selected: false });
        existingIds.add(r.id);
      }
    }
    session.updatedAt = Date.now();
    return session;
  }

  public stopSelection(userKey: string): void {
    const session = this.getSession(userKey);
    if (session) {
      session.selecting = false;
      session.updatedAt = Date.now();
    }
  }

  public addText(
    userKey: string,
    text: string,
    customLabel?: string,
    selected = true,
    existingId?: string
  ): SelectionEntry | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const session = this.ensureSession(userKey);

    if (existingId) {
      const found = session.items.find((it) => it.id === existingId);
      if (found) {
        found.selected = true;
        session.updatedAt = Date.now();
        return found;
      }
    }

    if (session.items.length >= MAX_SESSION_ITEMS) {
      return null;
    }

    const totalChars = session.items.reduce((sum, it) => sum + it.text.length, 0);
    if (totalChars >= MAX_DOC_EXPORT_CHARS) {
      return null;
    }

    const allowedText = trimmed.slice(0, MAX_DOC_EXPORT_CHARS - totalChars);
    const entry: SelectionEntry = {
      id: existingId || makeSnippetId(),
      label: buildAutoLabel(allowedText, customLabel),
      text: allowedText,
      createdAt: Date.now(),
      selected,
    };
    session.items.push(entry);
    session.updatedAt = Date.now();
    return entry;
  }

  public toggleItemById(userKey: string, id: string): DocSelectionSession | null {
    const session = this.getSession(userKey);
    if (!session) return null;
    const item = session.items.find((it) => it.id === id);
    if (item) {
      item.selected = !item.selected;
      session.updatedAt = Date.now();
    }
    return session;
  }

  public setAllSelected(userKey: string, value: boolean): DocSelectionSession | null {
    const session = this.getSession(userKey);
    if (!session) return null;
    for (const item of session.items) {
      item.selected = value;
    }
    session.updatedAt = Date.now();
    return session;
  }

  public removeLast(userKey: string): DocSelectionSession | null {
    const session = this.getSession(userKey);
    if (!session) return null;
    session.items.pop();
    session.updatedAt = Date.now();
    return session;
  }

  public clearSession(userKey: string): void {
    this.sessions.delete(userKey);
  }

  public getSelectedEntries(userKey: string): SelectionEntry[] {
    const session = this.getSession(userKey);
    if (!session) return [];
    return session.items.filter((it) => it.selected).slice(0, MAX_DOC_BLOCKS);
  }

  public getRecentAll(userKey: string): TextSnippet[] {
    return [...this.pruneRecent(userKey)];
  }

  /**
   * Collect all unique texts currently captured in this user's bot session
   * (recent messages, OCR extractions, and selection basket), ordered oldest-first.
   */
  public getAllCapturedBlocks(userKey: string): TextSnippet[] {
    const seenIds = new Set<string>();
    const seenTexts = new Set<string>();
    const combined: TextSnippet[] = [];

    const addIfUnique = (item: TextSnippet) => {
      const trimmed = item.text.trim();
      if (!trimmed) return;
      if (seenIds.has(item.id)) return;
      if (seenTexts.has(trimmed)) return;
      seenIds.add(item.id);
      seenTexts.add(trimmed);
      combined.push(item);
    };

    const session = this.getSession(userKey);
    if (session) {
      for (const item of session.items) {
        addIfUnique(item);
      }
    }
    const recent = this.pruneRecent(userKey);
    for (const item of [...recent].reverse()) {
      addIfUnique(item);
    }

    combined.sort((a, b) => a.createdAt - b.createdAt);
    return combined.slice(0, MAX_DOC_BLOCKS);
  }
}

export const docSessions = new DocSessionManager();
