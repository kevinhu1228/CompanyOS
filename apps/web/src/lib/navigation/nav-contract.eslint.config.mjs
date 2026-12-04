// The two nav-contract rules alone, for nav-contract.test.ts. The full web config
// also runs the React Compiler and type-aware rules, which pushed one lint of
// the candidate files past the test's 100 s kill (2026-12-03). The Next plugin and
// the browser globals come from the same eslint-config-next entry the full config
// uses: the Next rule only reports a `window` or `location` that is a global.
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';
import tsParser from '@typescript-eslint/parser';
import navContract from '../../../../../scripts/eslint/no-router-push-for-static-href.mjs';

const next = nextCoreWebVitals.find((entry) => entry.plugins?.['@next/next'] && entry.languageOptions?.globals);

export default [
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: next.languageOptions.globals,
    },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { '@next/next': next.plugins['@next/next'], 'nav-contract': navContract },
    rules: {
      '@next/next/no-location-assign-relative-destination': 'error',
      'nav-contract/no-router-push-for-static-href': 'error',
    },
  },
];
