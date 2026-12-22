const js = require('@eslint/js');
const globals = require('globals');
const tsParser = require('@typescript-eslint/parser');
const tsPlugin = require('@typescript-eslint/eslint-plugin');
const reactPlugin = require('eslint-plugin-react');
const reactHooksPlugin = require('eslint-plugin-react-hooks');
const jsxA11yPlugin = require('eslint-plugin-jsx-a11y');

const typescriptCompatibilityRules =
  tsPlugin.configs['eslint-recommended'].overrides[0].rules;

const sharedTypeCheckedRules = {
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-floating-promises': 'error',
  '@typescript-eslint/no-misused-promises': [
    'error',
    {checksVoidReturn: {attributes: false}},
  ],
  '@typescript-eslint/no-unused-vars': [
    'error',
    {
      argsIgnorePattern: '^_',
      caughtErrorsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
    },
  ],
  '@typescript-eslint/consistent-type-imports': [
    'error',
    {prefer: 'type-imports'},
  ],
};

const productionRules = {
  ...tsPlugin.configs['recommended-type-checked'].rules,
  ...tsPlugin.configs['strict-type-checked'].rules,
  ...sharedTypeCheckedRules,
  '@typescript-eslint/no-unsafe-assignment': 'error',
  '@typescript-eslint/no-unsafe-member-access': 'error',
  '@typescript-eslint/no-unsafe-argument': 'error',
  '@typescript-eslint/no-unsafe-call': 'error',
  '@typescript-eslint/no-inferrable-types': 'off',
  '@typescript-eslint/restrict-template-expressions': [
    'error',
    {
      allowNumber: true,
      allowBoolean: false,
      allowNullish: false,
      allowRegExp: false,
      allowAny: false,
    },
  ],
};

const packageRules = {
  ...tsPlugin.configs['recommended-type-checked'].rules,
  ...sharedTypeCheckedRules,
  '@typescript-eslint/restrict-template-expressions': [
    'error',
    {
      allowNumber: true,
      allowBoolean: false,
      allowNullish: false,
      allowRegExp: false,
      allowAny: false,
    },
  ],
  'no-restricted-syntax': [
    'error',
    {
      selector: "Property[key.name=/^(input|output)ContractId$/]",
      message:
        'Pass the defineContract() schema as input/output instead of a contract id string.',
    },
  ],
};

const testRules = {
  ...tsPlugin.configs.recommended.rules,
  ...sharedTypeCheckedRules,
  '@typescript-eslint/no-require-imports': 'off',
  '@typescript-eslint/no-unsafe-assignment': 'off',
  '@typescript-eslint/no-unsafe-member-access': 'off',
  '@typescript-eslint/no-unsafe-argument': 'off',
  '@typescript-eslint/no-unsafe-call': 'off',
  '@typescript-eslint/no-unsafe-return': 'off',
  '@typescript-eslint/require-await': 'off',
};

module.exports = [
  {
    ignores: [
      '**/dist/**',
      'web/src/api/generated/**',
      // Build output the package pipeline stages into; an interrupted build
      // leaves these behind. Git ignores them for the same reason.
      'packages/*/dist-build-*/**',
      'packages/*/dist-reproducibility-check-*/**',
      '**/node_modules/**',
      '**/coverage/**',
      'data/**',
      '.claude/**',
      'test/eval/.artifacts/**',
      // Benchmark run artifacts; already ignored by git and Docker, and a run
      // leaves root-owned directories behind that ESLint cannot even read.
      'benchmarks/*/.state/**',
      // Python virtualenvs vendor browser JS (matplotlib, urllib3); never our source.
      '**/.venv/**',
      // Eval overlay is copied INTO src/ only inside the eval Docker image.
      // From the repo root the imports under it (../features/..., ../shared/..)
      // do not resolve, so it must stay out of TypeScript/ESLint scope.
      'test/eval/overlay/**',
      // Same reason for the benchmark overlay: its imports resolve only after the image
      // build copies it into src/.
      'benchmarks/sprout-memory/overlay/**',
    ],
  },
  {
    files: ['**/*.{js,cjs,mjs,ts}'],
    ignores: ['web/src/**'],
    languageOptions: {
      globals: globals.node,
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-empty': ['error', {allowEmptyCatch: true}],
    },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
    },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tsParser,
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: typescriptCompatibilityRules,
  },
  {
    files: ['docker/**/*.ts'],
    rules: {
      ...tsPlugin.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': sharedTypeCheckedRules['@typescript-eslint/no-unused-vars'],
    },
  },
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.eslint.src.json'],
        tsconfigRootDir: __dirname,
      },
    },
    rules: productionRules,
  },
  {
    files: ['src/**/*.module.ts'],
    rules: {
      '@typescript-eslint/no-extraneous-class': 'off',
    },
  },
  {
    files: ['packages/*/src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: [
          './packages/*/tsconfig.build.json',
          './packages/sdk/tsconfig.json',
        ],
        tsconfigRootDir: __dirname,
      },
    },
    rules: packageRules,
  },
  {
    files: ['test/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.eslint.test.json'],
        tsconfigRootDir: __dirname,
      },
    },
    rules: testRules,
  },
  {
    files: ['packages/*/test/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: ['./packages/*/tsconfig.test.json'],
        tsconfigRootDir: __dirname,
      },
    },
    rules: testRules,
  },
  {
    files: ['packages/sdk/src/package.ts'],
    rules: {
      '@typescript-eslint/no-redundant-type-constituents': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
    },
  },
  {
    files: [
      'packages/scm/src/integrations/gitlab/stub/server.ts',
      'src/features/workflows/engine/dsl.ts',
    ],
    rules: {
      'no-control-regex': 'off',
    },
  },
  {
    files: ['web/src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      globals: globals.browser,
      parserOptions: {
        project: ['./web/tsconfig.json'],
        tsconfigRootDir: __dirname,
        ecmaFeatures: {jsx: true},
      },
    },
    settings: {react: {version: 'detect'}},
    plugins: {
      '@typescript-eslint': tsPlugin,
      react: reactPlugin,
      'react-hooks': reactHooksPlugin,
      'jsx-a11y': jsxA11yPlugin,
    },
    rules: {
      ...js.configs.recommended.rules,
      ...typescriptCompatibilityRules,
      ...productionRules,
      ...reactPlugin.configs.flat.recommended.rules,
      ...reactPlugin.configs.flat['jsx-runtime'].rules,
      ...reactHooksPlugin.configs.flat['recommended-latest'].rules,
      ...jsxA11yPlugin.flatConfigs.recommended.rules,
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'antd',
              message: 'Screens import from web/src/ui — only the UI kit may reach for antd directly.',
            },
          ],
          patterns: [
            {
              group: ['antd/*'],
              message: 'Screens import from web/src/ui — only the UI kit may reach for antd directly.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['web/src/ui/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
];
