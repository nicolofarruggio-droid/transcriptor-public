// ESLint flat config: the recommended rules from @eslint/js, with the globals
// of the runtime each file actually runs in (Node, browser, AudioWorklet).
import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    ignores: ['**/node_modules/', 'data/', 'interwyse/data/', 'data-demo/', '_site/', 'test-results/', 'playwright-report/'],
  },
  js.configs.recommended,
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      // `const { field, ...rest } = obj` is how a field is left out of an API response.
      'no-unused-vars': ['error', { ignoreRestSiblings: true }],
    },
  },
  {
    // Server, tooling and tests run in Node (ES modules, see package.json "type").
    files: ['server/**/*.js', 'scripts/**/*.js', 'test/**/*.js', 'demo/**/*.js', 'eslint.config.js'],
    languageOptions: { globals: globals.node },
  },
  {
    // Browser UI, loaded as ES modules without a build step.
    files: ['public/**/*.js'],
    ignores: ['public/pcm-worklet.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    // The static demo's in-browser backend (GitHub Pages).
    files: ['demo/browser-backend.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    // Loaded with audioWorklet.addModule(): runs in the AudioWorkletGlobalScope.
    files: ['public/pcm-worklet.js'],
    languageOptions: { globals: globals.audioWorklet },
  },
  {
    // Callbacks passed to Playwright's page.evaluate() / addInitScript() run in the page.
    files: ['test/e2e/**/*.js', 'test/helpers/claude-runtime-mock.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    // Interwyse: its server and tests run in Node, its web app in the browser.
    files: ['interwyse/src/**/*.js', 'interwyse/test/**/*.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['interwyse/web/**/*.js', 'interwyse/test/web.test.js'],
    ignores: ['interwyse/web/pcm-worklet.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['interwyse/web/pcm-worklet.js'],
    languageOptions: { globals: globals.audioWorklet },
  },
];
