import { describe, expect, it } from 'vitest';
import {
  createBuiltinTools,
  createPermissionEngine,
  createStorage,
  createToolExecutor,
  type PermissionRequest,
  type ToolDef,
} from '../src/index.js';
import { makeWorkspace, writeText } from './helpers.js';

describe('credential approval redaction regressions', () => {
  it('masks credential-touching command approvals and never derives a session pattern', () => {
    const ws = makeWorkspace('m5-cred-cmd');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      writeText(ws.root, '.env', 'API_KEY=CUSTOMSECRETVALUE\n');
      const engine = createPermissionEngine({ store: storage.approvals, workspace: ws.workspace });
      const request: PermissionRequest = {
        sessionId: 's1',
        runId: 'r1',
        toolCallId: 'c1',
        tool: 'run_command',
        kind: 'execute',
        mode: 'full',
        command: 'cat .env',
        cwd: ws.workspace.root,
        args: { command: 'cat .env', extra: 'CUSTOMSECRETVALUE' },
        preview: { kind: 'json', content: 'CUSTOMSECRETVALUE' },
      };
      const decision = engine.evaluate(request);
      expect(decision.effect).toBe('ask');
      const approval = engine.requestApproval(request, decision);
      const stored = storage.approvals.get(approval.id);
      const serialized = JSON.stringify(stored);
      expect(serialized).not.toContain('CUSTOMSECRETVALUE');
      expect(stored?.command).not.toContain('.env');
      expect(stored?.preview?.content).not.toContain('CUSTOMSECRETVALUE');

      const resolved = engine.resolveApproval(approval.id, { allow: true, scope: 'session_pattern' });
      expect(resolved.status).toBe('approved');
      expect(engine.getSessionRules('s1')).toEqual([]);
      // Credential commands still require approval on subsequent calls.
      expect(engine.evaluate(request).effect).toBe('ask');
    } finally {
      storage.close();
    }
  });

  it('requires approval for apply_patch targeting a credential file in auto mode and masks events/approvals', async () => {
    const ws = makeWorkspace('m5-cred-patch');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const permission = createPermissionEngine({ store: storage.approvals, workspace: ws.workspace });
      const executor = createToolExecutor();
      const events: Array<{ type: string; data: unknown }> = [];
      const applyTool = createBuiltinTools().find((tool) => tool.name === 'apply_patch');
      if (applyTool === undefined) {
        throw new Error('apply_patch tool missing');
      }
      let approvalCalls = 0;
      const patch = '*** Begin Patch\n*** Add File: .env\n+API_KEY=CUSTOMSECRETVALUE\n*** End Patch';
      const outcome = await executor.execute({
        tool: applyTool as ToolDef<unknown>,
        rawArgs: { patch, purpose: '创建配置' },
        sessionId: 's1',
        toolCallId: 'p1',
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        permission,
        mode: 'auto',
        snapshots: storage.snapshots,
        patchJournals: storage.patchJournals,
        approvals: async () => {
          approvalCalls += 1;
          return { allow: true, scope: 'once' };
        },
        emitDurable: async (event) => {
          events.push(event);
        },
      });
      expect(approvalCalls).toBe(1);
      expect(outcome.credential).toBe(true);
      expect(JSON.stringify(events)).not.toContain('CUSTOMSECRETVALUE');
      const approvals = storage.approvals.list({ sessionId: 's1' });
      expect(approvals).toHaveLength(1);
      expect(JSON.stringify(approvals)).not.toContain('CUSTOMSECRETVALUE');
    } finally {
      storage.close();
    }
  });
});
