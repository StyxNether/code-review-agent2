import { isSafeE2EHomeRoot, removeFixtureRoot, sweepFixtureRoots } from './fixture-home.mjs';

/**
 * Removes this Playwright run's fixture-server temp home after the project
 * webServer has been stopped (Windows force-kills it, so the fixture's own
 * SIGTERM/exit cleanup hooks never run). Configured paths are only honored
 * when they resolve to a cra2-e2e-home-* direct child of os.tmpdir(); orphaned
 * homes and e2e workspace dirs from dead processes are swept too, while temp
 * roots owned by live concurrent runs are left alone.
 */
export default function globalTeardown(): void {
  const configured = process.env.CRA2_E2E_HOME;
  if (configured !== undefined && isSafeE2EHomeRoot(configured)) {
    removeFixtureRoot(configured);
  }
  sweepFixtureRoots({ configured });
}
