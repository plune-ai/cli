import { defineConfig } from 'cypress';
// The PUBLISHED artifact, not the source: what is proved is that `dist` plugs into `setupNodeEvents`.
import { plune } from '../../dist/index.js';

/**
 * A foreign project, as far as the reporter is concerned: it enables `@plune-ai/cypress` the way the
 * README says, and nothing else in it knows Plune exists.
 */
const apiUrl = process.env.PLUNE_STUB_URL;
if (!apiUrl) {
  // Without this the core would fall back to production. A test must never be one missing variable away from that.
  throw new Error('PLUNE_STUB_URL must be set — this fixture must never reach a real deployment');
}

export default defineConfig({
  video: false,
  screenshotOnRunFailure: true,
  e2e: {
    specPattern: 'cypress/e2e/**/*.cy.js',
    supportFile: false,
    setupNodeEvents(on, config) {
      // Never an undefined token: the core would fall back to whatever `plune login` saved on this machine.
      plune(on, config, { apiUrl, token: 'stub-token' });
      return config;
    },
  },
});
