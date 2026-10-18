import '@testing-library/jest-dom/vitest';
import { webcrypto } from 'node:crypto';
import 'fake-indexeddb/auto';

// jsdom ships no WebCrypto `subtle` — polyfill from Node for the offline
// encryption layer tests. (Real browsers use their native WebCrypto.)
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}
