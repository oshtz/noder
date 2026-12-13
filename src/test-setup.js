import { afterEach, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('./utils/eventBus', () => ({
  emit: vi.fn(),
  on: vi.fn(() => () => {}),
}));

afterEach(() => {
  cleanup();
});

// jsdom exposes <dialog> but lacks the native modal methods.
if (global.HTMLDialogElement && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
}

if (!global.ResizeObserver) {
  global.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// Node 25+ ships its own `localStorage`/`sessionStorage` globals, which are
// unusable without a storage file and hide jsdom's. When the one in scope is
// not usable, put jsdom's real Storage back (or an in-memory one if jsdom's
// is not reachable), so tests behave the same on every Node version.
function createMemoryStorage() {
  let items = new Map();
  return {
    get length() {
      return items.size;
    },
    key: (index) => Array.from(items.keys())[index] ?? null,
    getItem: (key) => (items.has(String(key)) ? items.get(String(key)) : null),
    setItem: (key, value) => {
      items.set(String(key), String(value));
    },
    removeItem: (key) => {
      items.delete(String(key));
    },
    clear: () => {
      items = new Map();
    },
  };
}

const isUsableStorage = (read) => {
  try {
    return typeof read()?.setItem === 'function';
  } catch {
    return false;
  }
};

for (const name of ['localStorage', 'sessionStorage']) {
  if (isUsableStorage(() => globalThis[name])) continue;
  const fromJsdom = () => globalThis.jsdom?.window?.[name];
  const storage = isUsableStorage(fromJsdom) ? fromJsdom() : createMemoryStorage();
  Object.defineProperty(globalThis, name, { value: storage, configurable: true, writable: true });
}
