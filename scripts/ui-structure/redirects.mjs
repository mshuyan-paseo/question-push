/**
 * Shared import-redirect map for the two runner adapters — canonical-v3 G2.
 * Maps host SDK / react-native specifiers to the faithful doubles in this directory.
 * Order matters for prefix-matching alias engines: longest SDK specifier first.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function harnessRedirects() {
  return {
    '@getpaseo/plugin/client/ui': path.join(HERE, 'ui-doubles.tsx'),
    '@getpaseo/plugin/client': path.join(HERE, 'client-mock.tsx'),
    '@getpaseo/plugin': path.join(HERE, 'sdk-mock.ts'),
    'react-native': path.join(HERE, 'rn-mock.tsx'),
  };
}

/** React single-instance redirects resolved from the adopting repo's node_modules. */
export function reactRedirects(requireFn) {
  return {
    react: requireFn.resolve('react'),
    'react/jsx-runtime': requireFn.resolve('react/jsx-runtime'),
    'react-test-renderer': requireFn.resolve('react-test-renderer'),
  };
}