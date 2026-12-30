import test from 'node:test';
import assert from 'node:assert/strict';
import { isPageVisible } from '../../src/web/lib/useVisibilityClock.ts';

test('isPageVisible returns true when document is absent (SSR/Node)', () => {
  assert.equal(isPageVisible(), true);
});

test('isPageVisible reflects document.hidden state accurately', () => {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { hidden: true },
    });
    assert.equal(isPageVisible(), false);

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { hidden: false },
    });
    assert.equal(isPageVisible(), true);
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'document', prevDescriptor);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
  }
});
