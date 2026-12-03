// The PUBLISHED artifact, not the source: what is proved is that `dist` plugs into WebdriverIO's config.
import { PluneReporter, PluneService } from '../../dist/index.js';

/**
 * A foreign project, as far as the reporter is concerned: it enables `@plune-ai/webdriverio` the way the
 * README says, and nothing else in it knows Plune exists.
 */
const apiUrl = process.env.PLUNE_STUB_URL;
if (!apiUrl) {
  // Without this the core would fall back to production. A test must never be one missing variable away from that.
  throw new Error('PLUNE_STUB_URL must be set — this fixture must never reach a real deployment');
}
// Never an undefined token: the core would fall back to whatever `plune login` saved on this machine.
const plune = { apiUrl, token: 'stub-token' };

export const config = {
  runner: 'local',
  specs: ['./test/specs/**/*.e2e.js'],
  // Two spec files, two workers at once: the case the launcher service exists for.
  maxInstances: 2,
  capabilities: [
    {
      browserName: 'chrome',
      'goog:chromeOptions': { args: ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] },
    },
  ],
  logLevel: 'warn',
  framework: 'mocha',
  mochaOpts: { ui: 'bdd', timeout: 60_000 },
  reporters: [[PluneReporter, plune]],
  services: [[PluneService, plune]],
  // Uploads finish before a worker exits; WebdriverIO's default wait is 5 s.
  reporterSyncTimeout: 60_000,
  afterTest: async (_test, _context, { passed }) => {
    // The screenshot of a failure, as WebdriverIO's own guides take it; the reporter finds it in the command log.
    if (!passed) await browser.takeScreenshot();
  },
};
