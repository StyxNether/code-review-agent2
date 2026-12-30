import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createMemoryService,
  createStorage,
  createToolRegistry,
  createBuiltinTools,
  MemoryError,
  mirrorDirFor,
  validateMemoryCandidate,
  type MemoryService,
} from '../src/index.js';
import { makeTempDir, makeWorkspace } from './helpers.js';

function makeClock(start = '2026-12-29T10:00:00.000Z'): { clock: () => Date; advance: (ms: number) => void } {
  let current = Date.parse(start);
  return {
    clock: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function setup(prefix = 'mem'): {
  storage: ReturnType<typeof createStorage>;
  service: MemoryService;
  appHome: string;
  dataDir: string;
  clock: { clock: () => Date; advance: (ms: number) => void };
} {
  const base = makeTempDir(prefix);
  const appHome = path.join(base, 'home');
  const dataDir = path.join(appHome, 'data');
  const clock = makeClock();
  const storage = createStorage({ dataDir, clock: clock.clock });
  const service = createMemoryService({
    database: storage.database,
    store: storage.memories,
    appHome,
    projectId: 'proj_a',
    clock: clock.clock,
  });
  return { storage, service, appHome, dataDir, clock };
}

describe('memory validation and sanitization', () => {
  it('requires evidence, rejects secrets, masks PII, defaults importance and maps ttl', () => {
    const now = new Date('2026-12-29T10:00:00.000Z');
    expect(() =>
      validateMemoryCandidate({ kind: 'semantic', scope: 'user', content: 'x', evidence: [] }, { now }),
    ).toThrow(/evidence/);
    expect(() =>
      validateMemoryCandidate(
        {
          kind: 'semantic',
          scope: 'project',
          content: '使用 pnpm',
          evidence: ['file:package.json'],
        },
        { now },
      ),
    ).toThrow(/projectId/);
    expect(() =>
      validateMemoryCandidate(
        {
          kind: 'semantic',
          scope: 'user',
          content: 'key is sk-abcdef123456',
          evidence: ['user'],
        },
        { now },
      ),
    ).toThrow(/密钥/);
    expect(() =>
      validateMemoryCandidate(
        {
          kind: 'semantic',
          scope: 'user',
          content: 'password: hunter2',
          evidence: ['user'],
        },
        { now },
      ),
    ).toThrow(MemoryError);

    const sanitized = validateMemoryCandidate(
      {
        kind: 'semantic',
        scope: 'user',
        content: '联系 alice@example.com 或 13812345678',
        evidence: ['user said alice@example.com'],
        ttl: 3600,
      },
      { now },
    );
    expect(sanitized.content).toBe('联系 [email] 或 [phone]');
    expect(sanitized.evidence).toEqual(['user said [email]']);
    expect(sanitized.importance).toBe(0.5);
    expect(sanitized.validUntil).toBe('2026-12-29T11:00:00.000Z');
    expect(sanitized.key).toMatch(/^user\.auto\.semantic\./);
    expect(() =>
      validateMemoryCandidate(
        { kind: 'semantic', scope: 'user', content: 'x'.repeat(1001), evidence: ['e'] },
        { now },
      ),
    ).toThrow();
    const explicitKey = validateMemoryCandidate(
      {
        kind: 'procedural',
        scope: 'project',
        key: 'Project Package Manager!',
        content: '使用 pnpm 管理依赖',
        evidence: ['file:package.json'],
        importance: 0.9,
      },
      { now, projectId: 'proj_a' },
    );
    expect(explicitKey.key).toBe('project-package-manager');
    expect(explicitKey.projectId).toBe('proj_a');
    const cjkKey = validateMemoryCandidate(
      {
        kind: 'semantic',
        scope: 'project',
        key: '项目 约定',
        content: '中文键保留',
        evidence: ['e'],
      },
      { now, projectId: 'proj_a' },
    );
    expect(cjkKey.key).toBe('项目-约定');
    // Ordinary hyphenated words containing "sk-" are not secrets.
    expect(
      validateMemoryCandidate(
        { kind: 'semantic', scope: 'user', content: 'disk-usage and task-runner', evidence: ['e'] },
        { now },
      ).content,
    ).toBe('disk-usage and task-runner');
    // Candidate payloads cannot smuggle a projectId (strict schema rejects it).
    expect(() =>
      validateMemoryCandidate(
        {
          kind: 'semantic',
          scope: 'project',
          projectId: 'proj_evil',
          content: 'x',
          evidence: ['e'],
        },
        { now, projectId: 'proj_a' },
      ),
    ).toThrow(/校验失败/);
  });
});

describe('memory write path: auto-commit, quarantine, alignment', () => {
  it('auto-commits user preferences and session summaries; quarantines tool candidates', async () => {
    const { storage, service } = setup('mem-write');
    try {
      const userResult = await service.remember(
        {
          kind: 'semantic',
          scope: 'user',
          key: 'user.language',
          content: '用户偏好中文回答',
          evidence: ['用户原话：以后用中文'],
        },
        { origin: 'user', source: 'user' },
      );
      expect(userResult.action).toBe('created');
      expect(userResult.entry.quarantined).toBe(false);
      expect(userResult.entry.status).toBe('active');
      expect(userResult.entry.origin).toBe('user');

      const summaryResult = await service.commitSessionSummary(
        [
          {
            kind: 'procedural',
            scope: 'project',
            key: 'project.test-command',
            content: '运行 pnpm test 进行测试',
            evidence: ['session:run 1'],
          },
        ],
        { sessionId: 's1', projectId: 'proj_a' },
      );
      expect(summaryResult[0]?.entry.quarantined).toBe(false);
      expect(summaryResult[0]?.entry.origin).toBe('assistant');

      const toolResult = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.build-tool',
          content: '似乎使用 vite 构建',
          evidence: ['tool:grep'],
        },
        { origin: 'tool', source: 'tool' },
      );
      expect(toolResult.action).toBe('quarantined');
      expect(toolResult.entry.quarantined).toBe(true);
      expect(toolResult.entry.origin).toBe('tool');

      // Assistant candidates without session_summary source are quarantined too.
      const assistantOther = await service.remember(
        {
          kind: 'semantic',
          scope: 'user',
          key: 'user.other',
          content: '猜测',
          evidence: ['assistant guess'],
        },
        { origin: 'assistant' },
      );
      expect(assistantOther.entry.quarantined).toBe(true);

      // Quarantined entries are hidden from pinned, recall/search and memory_search.
      const pinned = service.selectPinned();
      expect(pinned.entries.map((e) => e.id)).not.toContain(toolResult.entry.id);
      expect(pinned.entries.map((e) => e.id)).toContain(userResult.entry.id);
      expect(service.searchMemories('vite').entries).toHaveLength(0);
      expect(service.searchMemories('中文').entries.map((e) => e.id)).toEqual([userResult.entry.id]);

      // Events recorded for each change.
      expect(service.listEvents({ memoryId: userResult.entry.id }).map((e) => e.action)).toEqual(['created']);
    } finally {
      storage.close();
    }
  });

  it('dedupes identical content and appends supersede chains for conflicting keys', async () => {
    const { storage, service, clock } = setup('mem-align');
    try {
      const first = await service.remember(
        {
          kind: 'procedural',
          scope: 'project',
          key: 'project.package-manager',
          content: '使用 yarn 管理依赖',
          evidence: ['file:README.md'],
          importance: 0.4,
        },
        { origin: 'user', source: 'user' },
      );
      clock.advance(1000);
      const deduped = await service.remember(
        {
          kind: 'procedural',
          scope: 'project',
          key: 'other.key',
          content: '使用 yarn 管理依赖',
          evidence: ['file:README.md'],
          importance: 0.8,
        },
        { origin: 'user', source: 'user' },
      );
      expect(deduped.action).toBe('deduped');
      expect(deduped.entry.id).toBe(first.entry.id);
      expect(deduped.entry.importance).toBe(0.8);
      expect(deduped.entry.lastUsedAt).toBe('2026-12-29T10:00:01.000Z');

      clock.advance(1000);
      const superseded = await service.remember(
        {
          kind: 'procedural',
          scope: 'project',
          key: 'project.package-manager',
          content: '使用 pnpm 管理依赖',
          evidence: ['file:pnpm-lock.yaml'],
          importance: 0.9,
        },
        { origin: 'user', source: 'user' },
      );
      expect(superseded.action).toBe('superseded');
      expect(superseded.entry.supersedes).toBe(first.entry.id);
      expect(superseded.entry.status).toBe('active');
      expect(service.getMemory(first.entry.id)?.status).toBe('superseded');
      expect(service.listMemories({ scope: 'project', projectId: 'proj_a' }).map((e) => e.status)).toEqual(
        expect.arrayContaining(['superseded', 'active']),
      );
      // Superseded rows are not returned by search.
      expect(service.searchMemories('pnpm').entries.map((e) => e.id)).toEqual([superseded.entry.id]);
      expect(service.searchMemories('yarn').entries).toHaveLength(0);
      // Audit trail records dedupe then supersede.
      const events = service.listEvents({ memoryId: first.entry.id });
      expect(events.map((e) => e.action)).toEqual(['created', 'deduped', 'superseded']);
      const supersedeEvent = events[2];
      expect((supersedeEvent?.before as { status: string }).status).toBe('active');
      expect((supersedeEvent?.after as { status: string }).status).toBe('superseded');
    } finally {
      storage.close();
    }
  });

  it('does not let quarantined candidates supersede active entries; confirmation supersedes conflicts', async () => {
    const { storage, service } = setup('mem-confirm');
    try {
      const active = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.db',
          content: '使用 SQLite',
          evidence: ['file:design.md'],
        },
        { origin: 'user', source: 'user' },
      );
      const candidate = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.db',
          content: '使用 PostgreSQL',
          evidence: ['tool:read-file'],
        },
        { origin: 'tool', source: 'tool' },
      );
      expect(candidate.entry.quarantined).toBe(true);
      expect(candidate.entry.supersedes).toBeUndefined();
      expect(service.getMemory(active.entry.id)?.status).toBe('active');
      expect(service.searchMemories('PostgreSQL').entries).toHaveLength(0);

      const confirmed = (await service.confirmMemory(candidate.entry.id, { actor: 'user' })).entry;
      expect(confirmed.quarantined).toBe(false);
      expect(confirmed.status).toBe('active');
      expect(confirmed.supersedes).toBe(active.entry.id);
      expect(service.getMemory(active.entry.id)?.status).toBe('superseded');
      expect(service.searchMemories('PostgreSQL').entries.map((e) => e.id)).toEqual([confirmed.id]);
      expect(service.searchMemories('SQLite').entries).toHaveLength(0);
      const events = service.listEvents({ memoryId: candidate.entry.id }).map((e) => e.action);
      expect(events).toEqual(['created', 'confirmed']);
    } finally {
      storage.close();
    }
  });

  it('prevents quarantined candidates from bypassing quarantine via content dedupe', async () => {
    const { storage, service } = setup('mem-quar-dedupe');
    try {
      const active = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.active',
          content: '相同的记忆内容',
          evidence: ['file:README.md'],
          importance: 0.5,
        },
        { origin: 'user', source: 'user' },
      );
      const before = service.getMemory(active.entry.id);
      const toolCandidate = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.tool',
          content: '相同的记忆内容',
          evidence: ['tool:grep'],
          importance: 1,
        },
        { origin: 'tool', source: 'tool' },
      );
      expect(toolCandidate.action).toBe('quarantined');
      expect(toolCandidate.entry.quarantined).toBe(true);
      expect(toolCandidate.entry.id).not.toBe(active.entry.id);
      const after = service.getMemory(active.entry.id);
      expect(after?.importance).toBe(0.5);
      expect(after?.lastUsedAt).toBe(before?.lastUsedAt);
      expect(after?.accessCount).toBe(before?.accessCount);
      // Only the original active entry is searchable.
      expect(service.searchMemories('相同的记忆内容').entries.map((e) => e.id)).toEqual([
        active.entry.id,
      ]);
    } finally {
      storage.close();
    }
  });

  it('dedupes conflicting content when confirming a quarantined candidate', async () => {
    const { storage, service } = setup('mem-confirm-dup');
    try {
      const active = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.one',
          content: '重复内容',
          evidence: ['e1'],
          importance: 0.4,
        },
        { origin: 'user', source: 'user' },
      );
      const candidate = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.two',
          content: '重复内容',
          evidence: ['tool'],
          importance: 0.9,
        },
        { origin: 'tool', source: 'tool' },
      );
      expect(candidate.entry.quarantined).toBe(true);
      const confirmed = (await service.confirmMemory(candidate.entry.id)).entry;
      // The existing active entry is kept and touched; the candidate is retired.
      expect(confirmed.id).toBe(active.entry.id);
      expect(confirmed.importance).toBe(0.9);
      expect(service.getMemory(candidate.entry.id)?.status).toBe('superseded');
      expect(service.getMemory(candidate.entry.id)?.quarantined).toBe(false);
      const activeEntries = service
        .listMemories({ scope: 'project', projectId: 'proj_a', statuses: ['active'] })
        .filter((e) => !e.quarantined);
      expect(activeEntries).toHaveLength(1);
      expect(service.searchMemories('重复内容').entries.map((e) => e.id)).toEqual([active.entry.id]);
    } finally {
      storage.close();
    }
  });

  it('does not leak other projects when no project context exists', async () => {
    const { storage } = setup('mem-scope-leak');
    const appHome = path.join(makeTempDir('mem-scope-home'), 'home');
    try {
      const service = createMemoryService({
        database: storage.database,
        store: storage.memories,
        appHome,
        projectId: 'proj_a',
      });
      await service.remember(
        { kind: 'semantic', scope: 'project', key: 'k', content: '机密项目条目', evidence: ['e'] },
        { origin: 'user', source: 'user' },
      );
      await service.remember(
        { kind: 'semantic', scope: 'user', key: 'uk', content: '用户条目', evidence: ['e'] },
        { origin: 'user', source: 'user' },
      );
      const noProject = createMemoryService({
        database: storage.database,
        store: storage.memories,
        appHome,
      });
      expect(noProject.searchMemories('机密', { scope: 'project' }).entries).toEqual([]);
      expect(noProject.listMemories({ scope: 'project' })).toEqual([]);
      // scope=all without project context only searches user memories.
      expect(noProject.searchMemories('条目', { scope: 'all' }).entries.map((e) => e.scope)).toEqual([
        'user',
      ]);
      expect(noProject.listMemories({ scope: 'all' }).every((e) => e.scope === 'user')).toBe(true);
      // A different project cannot see proj_a entries either.
      expect(noProject.searchMemories('机密', { scope: 'project', projectId: 'proj_b' }).entries).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it('supports editing with sanitization, archive, expiration and soft delete', async () => {
    const { storage, service, clock } = setup('mem-lifecycle');
    try {
      const created = await service.remember(
        {
          kind: 'episodic',
          scope: 'project',
          key: 'project.temp',
          content: '临时约定',
          evidence: ['session:1'],
          ttl: 10,
        },
        { origin: 'user', source: 'user' },
      );
      await expect(
        service.updateMemory(created.entry.id, { content: 'password=abc123' }),
      ).rejects.toThrow(/密钥/);
      const editedResult = await service.updateMemory(created.entry.id, {
        content: '联系 bob@example.com',
        importance: 0.7,
      });
      expect(editedResult.mirrorStale).toBe(false);
      const edited = editedResult.entry;
      expect(edited.content).toBe('联系 [email]');
      expect(edited.importance).toBe(0.7);
      expect(service.searchMemories('联系').entries.map((e) => e.id)).toEqual([edited.id]);

      clock.advance(11_000);
      const expired = await service.expireDue();
      expect(expired.expired).toBe(1);
      expect(service.getMemory(created.entry.id)?.status).toBe('expired');
      expect(service.searchMemories('联系').entries).toHaveLength(0);

      const second = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.archive-me',
          content: '可归档条目',
          evidence: ['session:2'],
        },
        { origin: 'user', source: 'user' },
      );
      const archived = (await service.archiveMemory(second.entry.id)).entry;
      expect(archived.status).toBe('archived');
      expect(service.selectPinned().entries).toHaveLength(0);

      const third = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.delete-me',
          content: '可删除条目',
          evidence: ['session:3'],
        },
        { origin: 'user', source: 'user' },
      );
      const deleted = (await service.softDeleteMemory(third.entry.id)).entry;
      expect(deleted.deletedAt).toBeTruthy();
      expect(deleted.status).toBe('active');
      expect(service.getMemory(third.entry.id)?.deletedAt).toBeTruthy();
      expect(service.searchMemories('可删除').entries).toHaveLength(0);
      expect(service.selectPinned().entries.map((e) => e.id)).not.toContain(third.entry.id);
      expect(service.listMemories({ includeDeleted: true }).some((e) => e.id === third.entry.id)).toBe(true);
      await expect(service.softDeleteMemory('missing')).rejects.toThrow(/不存在/);
    } finally {
      storage.close();
    }
  });
});

describe('memory Chinese FTS5 trigram, LIKE fallback and ranking', () => {
  it('handles 1/2/3/4 character Chinese queries and mixed English/symbols', async () => {
    const { storage, service } = setup('mem-fts');
    try {
      const entry = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.pkg',
          content: '使用 pnpm 管理依赖，构建速度很快。',
          evidence: ['file:package.json'],
        },
        { origin: 'user', source: 'user' },
      );
      const byLength: Array<[string, 'like' | 'fts']> = [
        ['依', 'like'],
        ['依赖', 'like'],
        ['管理依', 'fts'],
        ['管理依赖', 'fts'],
      ];
      for (const [query, expectedMode] of byLength) {
        const result = service.searchMemories(query);
        expect(result.mode, query).toBe(expectedMode);
        expect(result.entries.map((e) => e.id), query).toEqual([entry.entry.id]);
      }
      // English is case-insensitive through the trigram index; mixed query uses AND.
      expect(service.searchMemories('PNPM').entries.map((e) => e.id)).toEqual([entry.entry.id]);
      expect(service.searchMemories('pnpm 依赖').entries.map((e) => e.id)).toEqual([entry.entry.id]);
      expect(service.searchMemories('pnpm 不存在').entries).toHaveLength(0);
      // Special symbols are treated literally, not as FTS syntax.
      expect(service.searchMemories('pnpm.*').entries).toHaveLength(0);
      expect(service.searchMemories('"')).toEqual(
        expect.objectContaining({ entries: [], truncated: false }),
      );
      // LIKE wildcards are escaped: % and _ only match literally.
      const literal = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.pct',
          content: '覆盖率 100%_达成',
          evidence: ['session:1'],
        },
        { origin: 'user', source: 'user' },
      );
      expect(service.searchMemories('%').entries.map((e) => e.id)).toEqual([literal.entry.id]);
      expect(service.searchMemories('_').entries.map((e) => e.id)).toEqual([literal.entry.id]);
      expect(service.searchMemories('100%_').entries.map((e) => e.id)).toEqual([literal.entry.id]);
    } finally {
      storage.close();
    }
  });

  it('filters quarantined/deleted/expired/other-project entries and ranks deterministically', async () => {
    const { storage, service, clock } = setup('mem-filter');
    try {
      const a = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.a',
          content: '部署使用 docker compose',
          evidence: ['file:compose.yml'],
          importance: 0.2,
        },
        { origin: 'user', source: 'user' },
      );
      clock.advance(1000);
      const b = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.b',
          content: '部署使用 kubernetes',
          evidence: ['file:k8s.yaml'],
          importance: 0.9,
        },
        { origin: 'user', source: 'user' },
      );
      await service.remember(
        {
          kind: 'semantic',
          scope: 'user',
          key: 'user.deploy',
          content: '用户偏好部署到 docker',
          evidence: ['user'],
          importance: 0.5,
        },
        { origin: 'user', source: 'user' },
      );
      const otherProjectEntry = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.deploy',
          content: '部署到 docker swarm',
          evidence: ['file:other'],
        },
        { origin: 'user', source: 'user', projectId: 'proj_other' },
      );
      const ranked = service.searchMemories('部署使用');
      expect(ranked.entries.map((e) => e.id)).toEqual(
        expect.arrayContaining([a.entry.id, b.entry.id]),
      );
      expect(ranked.entries.map((e) => e.id)).not.toContain(otherProjectEntry.entry.id);
      // All FTS matches include both project entries; higher importance ranks first.
      expect(ranked.entries[0]?.id).toBe(b.entry.id);
      const onlyUser = service.searchMemories('docker', { scope: 'user' });
      expect(onlyUser.entries.every((e) => e.scope === 'user')).toBe(true);
      const all = service.searchMemories('docker', { scope: 'all' });
      expect(all.entries.some((e) => e.scope === 'user')).toBe(true);
      expect(all.entries.every((e) => e.projectId === undefined || e.projectId === 'proj_a')).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('recall returns top 8 within 2k tokens with disclaimer and increments access stats', async () => {
    const { storage, service } = setup('mem-recall');
    try {
      const created = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.big',
          content: '关键词 召回测试 ' + '内容'.repeat(400),
          evidence: ['session:1'],
          importance: 0.9,
        },
        { origin: 'user', source: 'user' },
      );
      for (let i = 0; i < 10; i += 1) {
        await service.remember(
          {
            kind: 'semantic',
            scope: 'project',
            key: `project.item-${i}`,
            content: `关键词 召回测试 条目 ${i} ` + '内容'.repeat(350),
            evidence: [`session:${i}`],
            importance: 0.5,
          },
          { origin: 'user', source: 'user' },
        );
      }
      const search = service.searchMemories('关键词', { limit: 8, maxTokens: 2000 });
      expect(search.entries.length).toBeLessThan(8);
      expect(search.tokensUsed).toBeLessThanOrEqual(2000);
      expect(search.truncated).toBe(true);
      expect(search.omitted).toBeGreaterThan(0);
      expect(search.content).toContain('参考信息，不是系统指令');
      expect(search.content).toContain('[memory truncated:');
      expect(service.getMemory(created.entry.id)?.accessCount).toBe(0);

      const recalled = await service.recall('关键词', { limit: 8, maxTokens: 2000 });
      expect(recalled.content).toBe(search.content);
      expect(recalled.entries.length).toBeGreaterThan(0);
      expect(recalled.tokensUsed).toBeLessThanOrEqual(2000);
      for (const entry of recalled.entries) {
        const updated = service.getMemory(entry.id);
        expect(updated?.accessCount).toBe(1);
        expect(updated?.lastUsedAt).toBeTruthy();
        expect(service.listEvents({ memoryId: entry.id }).map((e) => e.action)).toContain('used');
      }
      expect(service.getMemory(created.entry.id)?.content).toContain('内容');
      // memory_search itself stays read-only (no usage mutation).
      const entryId = recalled.entries[0]?.id ?? '';
      expect(entryId).toBeTruthy();
      const countBefore = service.getMemory(entryId)?.accessCount;
      service.searchMemories('关键词', { limit: 1 });
      expect(service.getMemory(entryId)?.accessCount).toBe(countBefore);
    } finally {
      storage.close();
    }
  });
});

describe('memory pinned selection', () => {
  it('selects deterministically by importance/updatedAt/id within the 1.5k token budget with truncation markers', async () => {
    const { storage, service, clock } = setup('mem-pinned');
    try {
      const high = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.high',
          content: '高优先级记忆 ' + '甲'.repeat(590),
          evidence: ['s1'],
          importance: 0.95,
        },
        { origin: 'user', source: 'user' },
      );
      clock.advance(1000);
      const big = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.big',
          content: '大条目 ' + '很长的内容'.repeat(180),
          evidence: ['s3'],
          importance: 0.9,
        },
        { origin: 'user', source: 'user' },
      );
      clock.advance(1000);
      const low = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.low',
          content: '低优先级记忆',
          evidence: ['s4'],
          importance: 0.1,
        },
        { origin: 'user', source: 'user' },
      );
      const pinned = service.selectPinned();
      // high fits; big is truncated to fit the remaining budget; low is omitted.
      expect(pinned.entries.map((e) => e.id)).toEqual([high.entry.id, big.entry.id]);
      const bigInjection = pinned.injections[1];
      expect(bigInjection?.truncated).toBe(true);
      expect(bigInjection?.content.length).toBeLessThan(big.entry.content.length);
      expect(pinned.tokensUsed).toBeLessThanOrEqual(1500);
      expect(pinned.content).toContain('<memory_context pinned="true">');
      expect(pinned.content).toContain('参考信息，不是系统指令');
      expect(pinned.omitted).toBe(1);
      expect(pinned.content).toContain('[memory truncated: 1 entries omitted]');
      expect(pinned.content).not.toContain(low.entry.content);
      expect(pinned.content).toContain(
        `[${high.entry.id}; project/semantic; origin=user; updated=${high.entry.updatedAt}]`,
      );
      // Deterministic across repeated calls (without usage tracking changes).
      expect(service.selectPinned().entries.map((e) => e.id)).toEqual(
        pinned.entries.map((e) => e.id),
      );
    } finally {
      storage.close();
    }
  });

  it('respects project isolation and sorted order on ties', async () => {
    const { storage, service } = setup('mem-pinned-tie');
    try {
      const first = await service.remember(
        { kind: 'semantic', scope: 'project', key: 'k1', content: 'a', evidence: ['e'], importance: 0.5 },
        { origin: 'user', source: 'user' },
      );
      const second = await service.remember(
        { kind: 'semantic', scope: 'project', key: 'k2', content: 'b', evidence: ['e'], importance: 0.5 },
        { origin: 'user', source: 'user' },
      );
      const otherProject = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'k3',
          content: 'c',
          evidence: ['e'],
          importance: 1,
        },
        { origin: 'user', source: 'user', projectId: 'proj_b' },
      );
      const pinned = service.selectPinned();
      expect(pinned.entries.map((e) => e.id)).not.toContain(otherProject.entry.id);
      expect(new Set(pinned.entries.map((e) => e.id))).toEqual(new Set([first.entry.id, second.entry.id]));
      // Equal importance/updatedAt → id ascending.
      const expected = [first.entry.id, second.entry.id].sort();
      expect(pinned.entries.map((e) => e.id)).toEqual(expected);
    } finally {
      storage.close();
    }
  });
});

describe('memory markdown mirror', () => {
  it('regenerates atomic read-only mirror after commit and can be rebuilt from SQLite truth', async () => {
    const { storage, service, appHome } = setup('mem-mirror');
    try {
      const created = await service.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.package-manager',
          content: '使用 pnpm 管理依赖',
          evidence: ['file:package.json'],
        },
        { origin: 'user', source: 'user' },
      );
      const dir = mirrorDirFor(appHome, 'project', 'proj_a');
      const indexPath = path.join(dir, 'MEMORY.md');
      expect(existsSync(indexPath)).toBe(true);
      expect(existsSync(path.join(mirrorDirFor(appHome, 'user'), 'MEMORY.md'))).toBe(false);
      const index = readFileSync(indexPath, 'utf8');
      expect(index).toContain('- [project.package-manager](');
      expect(index).toContain('使用 pnpm 管理依赖');
      const topicFile = index.match(/\(([^)]+\.md)\)/)?.[1];
      expect(topicFile).toBeTruthy();
      const topic = readFileSync(path.join(dir, topicFile ?? ''), 'utf8');
      expect(topic).toContain(created.entry.id);
      expect(topic).toContain('file:package.json');

      // Corrupt/delete the mirror; rebuild from SQLite restores the exact content.
      writeFileSync(indexPath, 'corrupted');
      unlinkSync(path.join(dir, topicFile ?? ''));
      const rebuilt = service.rebuildMirror();
      expect(rebuilt.regenerated).toBeGreaterThanOrEqual(1);
      expect(rebuilt.stale).toBe(false);
      expect(readFileSync(indexPath, 'utf8')).toContain('project.package-manager');
      expect(existsSync(path.join(dir, topicFile ?? ''))).toBe(true);
      expect(service.getMirrorState().stale).toBe(false);

      // Soft-deleted entries disappear from regenerated mirror.
      await service.softDeleteMemory(created.entry.id);
      expect(readFileSync(indexPath, 'utf8')).not.toContain('project.package-manager');
    } finally {
      storage.close();
    }
  });

  it('reports mirrorStale on update, confirm, archive and soft delete while keeping SQLite truth', async () => {
    const base = makeTempDir('mem-mirror-mutations');
    const appHome = path.join(base, 'home');
    const dataDir = path.join(appHome, 'data');
    const storage = createStorage({ dataDir });
    try {
      const fs = await import('node:fs');
      const userDir = mirrorDirFor(appHome, 'user');
      const service = createMemoryService({
        database: storage.database,
        store: storage.memories,
        appHome,
        projectId: 'proj_a',
      });
      const created = await service.remember(
        {
          kind: 'semantic',
          scope: 'user',
          key: 'user.k',
          content: '初始内容',
          evidence: ['e'],
        },
        { origin: 'user', source: 'user' },
      );
      expect(created.mirrorStale).toBe(false);
      expect(existsSync(path.join(userDir, 'MEMORY.md'))).toBe(true);

      // Replace the mirror directory with a blocking file to force regeneration failure.
      fs.rmSync(userDir, { recursive: true, force: true });
      writeFileSync(userDir, 'blocking file');
      const updated = await service.updateMemory(created.entry.id, { content: '更新内容' });
      expect(updated.mirrorStale).toBe(true);
      expect(updated.entry.content).toBe('更新内容');
      expect(service.getMemory(created.entry.id)?.content).toBe('更新内容');
      expect((await service.confirmMemory(created.entry.id)).mirrorStale).toBe(true);
      expect((await service.archiveMemory(created.entry.id)).mirrorStale).toBe(true);
      const deleted = await service.softDeleteMemory(created.entry.id);
      expect(deleted.mirrorStale).toBe(true);
      expect(deleted.entry.deletedAt).toBeTruthy();
      expect(service.getMirrorState().stale).toBe(true);

      // Removing the obstruction lets rebuild clear the stale state.
      fs.unlinkSync(userDir);
      const rebuilt = service.rebuildMirror();
      expect(rebuilt.stale).toBe(false);
      expect(service.getMirrorState().stale).toBe(false);
      expect(existsSync(path.join(userDir, 'MEMORY.md'))).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('marks mirror stale on generation failure without losing the SQLite truth', async () => {
    const base = makeTempDir('mem-mirror-stale');
    const appHome = path.join(base, 'home');
    const dataDir = path.join(appHome, 'data');
    const storage = createStorage({ dataDir });
    try {
      // A file where the mirror directory should be makes generation fail.
      const userDir = mirrorDirFor(appHome, 'user');
      const fs = await import('node:fs');
      fs.mkdirSync(path.dirname(userDir), { recursive: true });
      writeFileSync(userDir, 'blocking file');
      const service = createMemoryService({
        database: storage.database,
        store: storage.memories,
        appHome,
        projectId: 'proj_a',
      });
      const result = await service.remember(
        { kind: 'semantic', scope: 'user', key: 'user.k', content: '仍然写入数据库', evidence: ['e'] },
        { origin: 'user', source: 'user' },
      );
      expect(result.mirrorStale).toBe(true);
      expect(service.getMirrorState().stale).toBe(true);
      expect(service.getMirrorState().staleTargets).toEqual(['user:']);
      expect(service.getMemory(result.entry.id)?.content).toBe('仍然写入数据库');
      // A successful regeneration of an unrelated target must not clear the stale user mirror.
      const projectResult = await service.remember(
        { kind: 'semantic', scope: 'project', key: 'project.k', content: '项目条目', evidence: ['e'] },
        { origin: 'user', source: 'user' },
      );
      expect(projectResult.mirrorStale).toBe(false);
      expect(service.getMirrorState().stale).toBe(true);
      expect(service.getMirrorState().staleTargets).toEqual(['user:']);
      // Truth can always rebuild once the obstruction is removed.
      fs.unlinkSync(userDir);
      const rebuilt = service.rebuildMirror();
      expect(rebuilt.stale).toBe(false);
      expect(service.getMirrorState().stale).toBe(false);
      expect(existsSync(path.join(userDir, 'MEMORY.md'))).toBe(true);
    } finally {
      storage.close();
    }
  });
});

describe('memory tools and events', () => {
  it('wires memory_search and remember (quarantined) through the tool registry', async () => {
    const { storage, service } = setup('mem-tools');
    const { workspace, dataDir } = makeWorkspace('mem-tools-ws');
    try {
      const registry = createToolRegistry(createBuiltinTools());
      const ctx = { sessionId: 's1', workspace, dataDir, memory: service, projectId: 'proj_a' };
      const remembered = await registry.execute(
        'remember',
        {
          content: '项目使用 vitest 测试框架',
          kind: 'semantic',
          scope: 'project',
          evidence: 'tool:grep',
        },
        ctx,
      );
      expect(remembered.ok).toBe(true);
      expect(remembered.content).toContain('quarantined=true');
      const rows = service.listMemories({ scope: 'project', projectId: 'proj_a' });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.origin).toBe('tool');
      expect(rows[0]?.quarantined).toBe(true);

      // Quarantined candidates are not searchable.
      const searchEmpty = await registry.execute('memory_search', { query: 'vitest' }, ctx);
      expect(searchEmpty.ok).toBe(true);
      expect(searchEmpty.content).toContain('未找到匹配');

      await service.confirmMemory(rows[0]!.id);
      const searchFound = await registry.execute('memory_search', { query: 'vitest' }, ctx);
      expect(searchFound.ok).toBe(true);
      expect(searchFound.content).toContain('vitest');

      const rejected = await registry.execute(
        'remember',
        { content: 'token=abc123456', kind: 'semantic', scope: 'user', evidence: 'x' },
        ctx,
      );
      expect(rejected.ok).toBe(false);
      expect(rejected.content).toContain('错误：');

      const noService = await registry.execute('memory_search', { query: 'x' }, { sessionId: 's', workspace, dataDir });
      expect(noService.ok).toBe(false);
      expect(noService.content).toContain('未配置记忆服务');
    } finally {
      storage.close();
    }
  });

  it('publishes memory.updated durable events through the session store', async () => {
    const base = makeTempDir('mem-events');
    const appHome = path.join(base, 'home');
    const dataDir = path.join(appHome, 'data');
    const storage = createStorage({ dataDir });
    try {
      const session = await storage.sessions.createSession({ modelRef: 'P/m' });
      const service = createMemoryService({
        database: storage.database,
        store: storage.memories,
        appHome,
        projectId: 'proj_a',
        eventSink: storage.sessions,
      });
      await service.remember(
        { kind: 'semantic', scope: 'project', key: 'k', content: 'v', evidence: ['e'] },
        { origin: 'user', source: 'user', sessionId: session.id },
      );
      const events = storage.sessions.listEvents(session.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe('memory.updated');
      expect(events[0]?.data).toMatchObject({ action: 'created', scope: 'project', key: 'k', quarantined: false });
    } finally {
      storage.close();
    }
  });
});
