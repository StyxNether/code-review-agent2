/**
 * Blocks accidental real HTTP requests from Vitest workers. Tests that need
 * HTTP must inject a fake fetch/transport; this guard covers calls that fall
 * back to globalThis.fetch (for example provider lookups or ChatOpenAI).
 */
function cra2TestNetworkGuard(): Promise<never> {
  return Promise.reject(
    new Error('测试禁止真实网络请求（globalThis.fetch 已禁用）；请注入 fake fetch 或脚本化模型。'),
  );
}

globalThis.fetch = cra2TestNetworkGuard;
