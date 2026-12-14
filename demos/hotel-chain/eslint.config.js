/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import js from '@eslint/js'
import webmcp from '@swissspidy/eslint-plugin-webmcp'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
      webmcp.configs.recommended,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    rules: {
      // Routine view navigation and booking-form hand-off tools intentionally
      // omit consequentialHint per webmcp-skills annotations guidance (and
      // webmcp-types@^0.1.7 used by use-webmcp-tool@^0.3.0 does not type it).
      'webmcp/navigation-consequential': 'off',
    },
  },
])
