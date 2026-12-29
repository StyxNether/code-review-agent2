import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  decodeBuffer,
  summarizeDiff,
  type MessageRecord,
  type RunRecord,
  type SessionRecord,
  type TurnRecord,
  type WorkspaceRecord,
} from '@cra2/core';
import type {
  EventEnvelope,
  PersistedMessage,
  RunDto,
  SessionChange,
  SessionDto,
  TurnDto,
  WorkspaceDto,
} from '@cra2/protocol';
import type { ServerContext } from './context.js';

export function toWorkspaceDto(record: WorkspaceRecord): WorkspaceDto {
  return {
    id: record.id,
    path: record.path,
    pathReal: record.pathReal,
    name: record.name,
    createdAt: record.createdAt,
  };
}

export function toSessionDto(record: SessionRecord): SessionDto {
  return {
    id: record.id,
    ...(record.workspaceId !== undefined ? { workspaceId: record.workspaceId } : {}),
    title: record.title,
    modelRef: record.modelRef,
    permissionMode: record.permissionMode,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    archived: record.archived,
    ...(record.staticPrefixFingerprint !== undefined
      ? { staticPrefixFingerprint: record.staticPrefixFingerprint }
      : {}),
    contextEpoch: record.contextEpoch,
  };
}

export function toMessageDto(record: MessageRecord): PersistedMessage {
  return {
    id: record.id,
    sessionId: record.sessionId,
    seq: record.seq,
    role: record.role,
    kind: record.kind,
    content: record.content,
    ...(record.toolCalls !== undefined ? { toolCalls: record.toolCalls } : {}),
    ...(record.toolCallId !== undefined ? { toolCallId: record.toolCallId } : {}),
    internal: record.internal,
    ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
    epoch: record.epoch,
    ...(record.coversSeqStart !== undefined ? { coversSeqStart: record.coversSeqStart } : {}),
    ...(record.coversSeqEnd !== undefined ? { coversSeqEnd: record.coversSeqEnd } : {}),
    createdAt: record.createdAt,
  };
}

export function toRunDto(record: RunRecord): RunDto {
  return {
    id: record.id,
    sessionId: record.sessionId,
    kind: record.kind,
    status: record.status,
    model: record.model,
    startedAt: record.startedAt,
    ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
    ...(record.usageSummary !== undefined ? { usageSummary: record.usageSummary } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    permissionMode: record.permissionMode,
  };
}

export function toTurnDto(record: TurnRecord): TurnDto {
  return {
    id: record.id,
    sessionId: record.sessionId,
    ...(record.runId !== undefined ? { runId: record.runId } : {}),
    ...(record.userMessageId !== undefined ? { userMessageId: record.userMessageId } : {}),
    ...(record.clientMessageId !== undefined ? { clientMessageId: record.clientMessageId } : {}),
    status: record.status,
    createdAt: record.createdAt,
    ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
  };
}

export function toEventEnvelope(record: {
  seq: number;
  ts: string;
  sessionId: string;
  runId?: string;
  type: EventEnvelope['type'];
  data: unknown;
}): EventEnvelope {
  return {
    seq: record.seq,
    ts: record.ts,
    sessionId: record.sessionId,
    ...(record.runId !== undefined ? { runId: record.runId } : {}),
    type: record.type,
    data: record.data,
  };
}

const MAX_DIFF_INPUT_BYTES = 256 * 1024;

function readTextLimited(target: string): string | undefined {
  try {
    const bytes = readFileSync(target);
    const slice = bytes.length > MAX_DIFF_INPUT_BYTES ? bytes.subarray(0, MAX_DIFF_INPUT_BYTES) : bytes;
    const decoded = decodeBuffer(slice, { allowLossy: true });
    return decoded.ok ? decoded.decoded.text : slice.toString('utf8');
  } catch {
    return undefined;
  }
}

function toPosixRelative(root: string, target: string): string {
  const rel = path.relative(root, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return path.basename(target);
  }
  return rel.split(path.sep).join('/');
}

/**
 * Derives the per-turn change list from write-time snapshots: each entry diffs
 * the pre-write backup against the current file state. Credential-class paths
 * are always masked (their raw bytes must never reach the browser).
 */
export function computeSessionChanges(ctx: ServerContext, sessionId: string): SessionChange[] {
  const snapshots = ctx.storage.snapshots.listBySession(sessionId);
  if (snapshots.length === 0) {
    return [];
  }
  const session = ctx.storage.sessions.getSession(sessionId);
  const workspaceRecord =
    session?.workspaceId !== undefined ? ctx.storage.workspaces.get(session.workspaceId) : undefined;
  const root = workspaceRecord?.pathReal ?? workspaceRecord?.path;
  let workspace: ReturnType<ServerContext['core']['tools']['workspaceFactory']> | undefined;
  if (root !== undefined) {
    try {
      workspace = ctx.core.tools.workspaceFactory(root);
    } catch {
      workspace = undefined;
    }
  }
  const undoneTurns = new Set(
    ctx.storage.sessions
      .listTurns(sessionId)
      .filter((turn) => turn.status === 'undone')
      .map((turn) => turn.id),
  );
  const groups = new Map<string, Map<string, (typeof snapshots)[number]>>();
  for (const snapshot of snapshots) {
    if (snapshot.turnId !== undefined && undoneTurns.has(snapshot.turnId)) {
      continue;
    }
    const groupKey = snapshot.turnId ?? snapshot.id;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = new Map();
      groups.set(groupKey, group);
    }
    if (!group.has(snapshot.path)) {
      group.set(snapshot.path, snapshot);
    }
  }
  const changes: SessionChange[] = [];
  for (const group of groups.values()) {
    for (const snapshot of group.values()) {
      const resolved = workspace?.resolve(snapshot.path);
      const credential = resolved?.credential === true;
      const existsNow = existsSync(snapshot.path);
      const beforeText =
        snapshot.beforeExists && snapshot.backupPath !== undefined && existsSync(snapshot.backupPath)
          ? (readTextLimited(snapshot.backupPath) ?? '')
          : '';
      const afterText = existsNow ? (readTextLimited(snapshot.path) ?? '') : '';
      const kind: SessionChange['kind'] =
        !snapshot.beforeExists && existsNow ? 'create' : snapshot.beforeExists && !existsNow ? 'delete' : 'update';
      const relativePath =
        root !== undefined ? toPosixRelative(root, snapshot.path) : path.basename(snapshot.path);
      let change: SessionChange;
      if (credential) {
        change = {
          snapshotId: snapshot.id,
          path: relativePath,
          ...(snapshot.turnId !== undefined ? { turnId: snapshot.turnId } : {}),
          ...(snapshot.runId !== undefined ? { runId: snapshot.runId } : {}),
          kind,
          existsNow,
          diff: '（凭证文件内容已脱敏）',
          addedLines: 0,
          removedLines: 0,
          credentialMasked: true,
        };
      } else {
        const summary = summarizeDiff(relativePath, beforeText, afterText);
        if (summary.diff.trim() === '' || (beforeText === afterText && snapshot.beforeExists === existsNow)) {
          continue;
        }
        change = {
          snapshotId: snapshot.id,
          path: relativePath,
          ...(snapshot.turnId !== undefined ? { turnId: snapshot.turnId } : {}),
          ...(snapshot.runId !== undefined ? { runId: snapshot.runId } : {}),
          kind,
          existsNow,
          diff: summary.diff,
          addedLines: summary.addedLines,
          removedLines: summary.removedLines,
        };
      }
      changes.push(change);
    }
  }
  return changes.slice(-50);
}
