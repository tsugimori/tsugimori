import perfectionist from 'eslint-plugin-perfectionist';
import tseslint from 'typescript-eslint';

export default [
  { ignores: ['**/dist/**', '**/drizzle/**', '**/.nuxt/**', '**/.output/**'] },
  ...tseslint.configs.recommended,
  {
    rules: {
      'perfectionist/sort-imports': 'error',
      'perfectionist/sort-interfaces': 'error',
      'perfectionist/sort-named-exports': 'error',
      'perfectionist/sort-named-imports': 'error',
      'perfectionist/sort-object-types': 'error',
    },
    plugins: { perfectionist },
  },
  {
    files: ['plugins/**/*.{js,ts}'],
    ignores: ['plugins/browser-chromium/test/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex:
                '^@tsugimori/(?!(?:(?:plugin-sdk|egress)(?:$|/)))|(?:^|/)packages/',
              message:
                'Official plugins may import @tsugimori/plugin-sdk and @tsugimori/egress.',
            },
          ],
        },
      ],
    },
  },
];
