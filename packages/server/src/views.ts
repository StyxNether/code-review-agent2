import type {
  MessageRecord,
  RunRecord,
  SessionRecord,
  TurnRecord,
  WorkspaceRecord,
} from '@cra2/core';
import type {
  EventEnvelope,
  PersistedMessage,
  RunDto,
  SessionDto,
  TurnDto,
  WorkspaceDto,
} from '@cra2/protocol';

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
