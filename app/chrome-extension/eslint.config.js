import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import pluginVue from 'eslint-plugin-vue';
import { defineConfig } from 'eslint/config';
import prettierConfig from 'eslint-config-prettier';

export default defineConfig([
  // Global ignores - these apply to all configurations
  {
    ignores: [
      'dist/**',
      '.output/**',
      '.wxt/**',
      'node_modules/**',
      'logs/**',
      '*.log',
      '.cache/**',
      '.temp/**',
      '.vscode/**',
      '!.vscode/extensions.json',
      '.idea/**',
      '.DS_Store',
      'Thumbs.db',
      '*.zip',
      '*.tar.gz',
      'stats.html',
      'stats-*.json',
      'libs/**',
      'workers/**',
      'public/libs/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.{js,mjs,cjs,ts,vue}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        chrome: 'readonly',
      },
    },
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      'no-empty': 'off',
      // Chrome no longer allows the `unload` event: it is rejected by Permissions Policy
      // ("Permissions policy violation: unload is not allowed in this document.") so the handler
      // never runs, and merely registering it keeps the page out of the back/forward cache.
      // Content scripts use ctx.onInvalidated(); pages use pagehide.
      // `beforeunload` and `pagehide` stay allowed (inject-scripts rely on them).
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.property.name='addEventListener'][arguments.0.value='unload']",
          message:
            "'unload' is blocked by Permissions Policy (it never fires and breaks bfcache). Use ctx.onInvalidated() in content scripts, pagehide in pages.",
        },
        {
          selector:
            "CallExpression[callee.property.name='addEventListener'][arguments.0.quasis.0.value.cooked='unload']",
          message:
            "'unload' is blocked by Permissions Policy (it never fires and breaks bfcache). Use ctx.onInvalidated() in content scripts, pagehide in pages.",
        },
        {
          selector: "AssignmentExpression[left.property.name='onunload']",
          message:
            "'unload' is blocked by Permissions Policy (it never fires and breaks bfcache). Use ctx.onInvalidated() in content scripts, pagehide in pages.",
        },
      ],
    },
  },
  pluginVue.configs['flat/essential'],
  { files: ['**/*.vue'], languageOptions: { parserOptions: { parser: tseslint.parser } } },
  // Prettier configuration - must be placed last to override previous rules
  prettierConfig,
]);
