import js from '@eslint/js'
import globals from 'globals'

export default [
  { ignores: ['client/dist/**', 'node_modules/**'] },
  {
    files: ['server/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node, ...globals.jest },
    },
    rules: js.configs.recommended.rules,
  },
]
