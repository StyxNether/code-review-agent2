import { describe, expect, it } from 'vitest';
import {
  FileChangeSchema,
  MemoryEntrySchema,
  ReadFileInfoSchema,
  ReadRangeSchema,
  ReviewRecordSchema,
  ReviewResultSchema,
  ReviewTargetSchema,
  ToolKindSchema,
  ToolResultSchema,
} from '../src/index.js';

const memory = {
  id: 'mem_1',
  scope: 'project',
  projectId: 'proj_1',
  kind: 'semantic',
  key: 'project.package-manager',
  content: '使用 pnpm 管理依赖。',
  evidence: ['file:package.json'],
  status: 'active',
  origin: 'user',
  quarantined: false,
  importance: 0.8,
  createdAt: '2026-12-29T10:00:00.000Z',
  updatedAt: '2026-12-29T10:00:00.000Z',
  accessCount: 0,
};

describe('tool DTO schemas', () => {
  it('parses ToolResult and allows metadata extensions', () => {
    const result = ToolResultSchema.parse({
      ok: true,
      content: 'ok',
      truncated: false,
      metadata: {
        files: [{ path: 'a.ts', kind: 'update', addedLines: 2, removedLines: 1 }],
        exitCode: 0,
        durationMs: 12.5,
        extra: 'kept',
      },
    });
    expect(result.metadata?.exitCode).toBe(0);
    expect(result.metadata?.files?.[0]?.path).toBe('a.ts');
  });

  it('validates file changes, read ranges, and read metadata', () => {
    expect(FileChangeSchema.safeParse({ path: 'a.ts', kind: 'create' }).success).toBe(true);
    expect(FileChangeSchema.safeParse({ path: 'a.ts', kind: 'rename' }).success).toBe(false);
    expect(ReadRangeSchema.parse({ path: 'a.ts' })).toEqual({ path: 'a.ts', offset: 1, limit: 2000 });
    expect(ReadRangeSchema.safeParse({ path: 'a.ts', limit: 2001 }).success).toBe(false);
    expect(
      ReadFileInfoSchema.parse({
        totalLines: 100,
        startLine: 1,
        endLine: 100,
        truncated: false,
        nextOffset: 101,
        encoding: 'utf-8',
      }).nextOffset,
    ).toBe(101);
    expect(ToolKindSchema.safeParse('mutate').success).toBe(true);
    expect(ToolKindSchema.safeParse('admin').success).toBe(false);
  });
});

describe('memory entry schema', () => {
  it('parses valid project and user entries', () => {
    expect(MemoryEntrySchema.parse(memory).accessCount).toBe(0);
    const userEntry = { ...memory, id: 'mem_2', scope: 'user', projectId: undefined };
    expect(MemoryEntrySchema.parse(userEntry).scope).toBe('user');
  });

  it('rejects project entries without projectId, overlong content, and bad importance', () => {
    const { projectId: _projectId, ...withoutProject } = memory;
    expect(MemoryEntrySchema.safeParse(withoutProject).success).toBe(false);
    expect(MemoryEntrySchema.safeParse({ ...memory, content: 'x'.repeat(1001) }).success).toBe(false);
    expect(MemoryEntrySchema.safeParse({ ...memory, importance: 1.2 }).success).toBe(false);
    expect(MemoryEntrySchema.safeParse({ ...memory, status: 'deleted' }).success).toBe(false);
  });

  it('supports archived entries, quarantine, origin, soft delete and requires evidence', () => {
    expect(MemoryEntrySchema.safeParse({ ...memory, status: 'archived' }).success).toBe(true);
    expect(MemoryEntrySchema.safeParse({ ...memory, origin: 'tool', quarantined: true }).success).toBe(true);
    expect(
      MemoryEntrySchema.safeParse({ ...memory, deletedAt: '2026-12-29T11:00:00.000Z' }).success,
    ).toBe(true);
    expect(MemoryEntrySchema.safeParse({ ...memory, evidence: [] }).success).toBe(false);
    expect(MemoryEntrySchema.safeParse({ ...memory, origin: 'system' }).success).toBe(false);
    expect(MemoryEntrySchema.safeParse({ ...memory, quarantined: 'no' }).success).toBe(false);
  });
});

describe('review result schema', () => {
  it('parses findings and defaults uncertain to false', () => {
    const result = ReviewResultSchema.parse({
      files: [
        {
          file: 'a.py',
          findings: [
            { severity: '严重', location: 'a.py:42', issue: '未处理除以零', suggestion: '检查分母' },
            { severity: '建议', location: 'a.py:1', issue: '缺少注释', suggestion: '补充说明', uncertain: true },
          ],
          summary: '存在严重问题',
        },
      ],
      summary: '共 1 个文件',
    });
    expect(result.files[0]?.findings[0]?.uncertain).toBe(false);
    expect(result.files[0]?.findings[1]?.uncertain).toBe(true);
  });

  it('rejects invalid severity, empty issue/location, empty files and blank summary', () => {
    const validFinding = { severity: '一般', location: 'a.py:1', issue: 'x', suggestion: 'y' };
    expect(
      ReviewResultSchema.safeParse({
        files: [{ file: 'a.py', findings: [{ ...validFinding, severity: 'critical' }], summary: '' }],
        summary: '',
      }).success,
    ).toBe(false);
    expect(
      ReviewResultSchema.safeParse({
        files: [{ file: 'a.py', findings: [{ ...validFinding, issue: '' }], summary: '' }],
        summary: '',
      }).success,
    ).toBe(false);
    expect(
      ReviewResultSchema.safeParse({
        files: [{ file: 'a.py', findings: [{ ...validFinding, location: '' }], summary: '' }],
        summary: '',
      }).success,
    ).toBe(false);
    expect(ReviewResultSchema.safeParse({ files: [] }).success).toBe(false);
    expect(ReviewResultSchema.safeParse({ files: [], summary: '整体摘要' }).success).toBe(false);
    const validFile = { file: 'a.py', findings: [], summary: '' };
    expect(ReviewResultSchema.safeParse({ files: [validFile] }).success).toBe(false);
    expect(ReviewResultSchema.safeParse({ files: [validFile], summary: '' }).success).toBe(false);
    expect(ReviewResultSchema.safeParse({ files: [validFile], summary: '   \n' }).success).toBe(false);
    expect(ReviewResultSchema.safeParse({ files: [validFile], summary: '整体摘要' }).success).toBe(true);
  });

  it('validates review targets and persisted review records', () => {
    const target = ReviewTargetSchema.parse({
      kind: 'project',
      root: '/repo',
      files: ['src/a.ts'],
      truncated: true,
    });
    expect(target.kind).toBe('project');
    expect(ReviewTargetSchema.safeParse({ kind: 'other', root: '/repo', files: [] }).success).toBe(false);
    const record = ReviewRecordSchema.parse({
      id: 'rev_1',
      runId: 'run_1',
      sessionId: 'sess_1',
      kind: 'inline',
      target: { kind: 'inline', root: '/repo/src', files: ['a.ts'] },
      result: { files: [{ file: 'a.ts', findings: [], summary: '未发现问题' }], summary: '未发现问题' },
      reportPath: '/data/artifacts/reviews/run_1.md',
      createdAt: '2026-12-29T10:00:00.000Z',
    });
    expect(record.result.files).toHaveLength(1);
    expect(
      ReviewRecordSchema.safeParse({
        ...record,
        result: { files: [], summary: '' },
      }).success,
    ).toBe(false);
    expect(
      ReviewRecordSchema.safeParse({
        ...record,
        createdAt: 'not-a-date',
      }).success,
    ).toBe(false);
  });
});
