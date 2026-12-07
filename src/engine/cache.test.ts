import { describe, expect, it } from 'vitest';
import { getReusableValues, getStoredValues, isLikelyExpired } from './cache';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

describe('getStoredValues', () => {
  it('returns nothing for missing data', () => {
    expect(getStoredValues(undefined)).toEqual([]);
    expect(getStoredValues({})).toEqual([]);
  });

  it('prefers the outputs array', () => {
    expect(getStoredValues({ outputs: ['a', 'b'], output: 'a' })).toEqual(['a', 'b']);
  });

  it('drops empty and non-string entries from outputs', () => {
    expect(getStoredValues({ outputs: ['a', '', null, 3, 'b'] })).toEqual(['a', 'b']);
  });

  it('falls back to output when outputs has no usable entries', () => {
    expect(getStoredValues({ outputs: [], output: 'single' })).toEqual(['single']);
    expect(getStoredValues({ outputs: ['', null], output: 'single' })).toEqual(['single']);
    expect(getStoredValues({ outputs: 'not-an-array', output: 'single' })).toEqual(['single']);
  });

  it('ignores an empty or non-string output', () => {
    expect(getStoredValues({ output: '' })).toEqual([]);
    expect(getStoredValues({ output: 42 })).toEqual([]);
    expect(getStoredValues({ output: null })).toEqual([]);
  });
});

describe('isLikelyExpired', () => {
  const replicateUrl = 'https://replicate.delivery/pbxt/abc/out.png';

  it('never expires values that are not Replicate URLs', () => {
    expect(isLikelyExpired(['some generated text'], undefined, NOW)).toBe(false);
    expect(isLikelyExpired(['https://fal.media/files/a.png'], undefined, NOW)).toBe(false);
    expect(isLikelyExpired(['data:image/png;base64,AAAA'], NOW - 24 * 60 * MINUTE, NOW)).toBe(
      false
    );
  });

  it('treats Replicate URLs without a run time as expired', () => {
    expect(isLikelyExpired([replicateUrl], undefined, NOW)).toBe(true);
    expect(isLikelyExpired([replicateUrl], '2026-01-01T00:00:00Z', NOW)).toBe(true);
  });

  it('keeps Replicate URLs for 50 minutes', () => {
    expect(isLikelyExpired([replicateUrl], NOW - 49 * MINUTE, NOW)).toBe(false);
    expect(isLikelyExpired([replicateUrl], NOW - 50 * MINUTE, NOW)).toBe(false);
    expect(isLikelyExpired([replicateUrl], NOW - 50 * MINUTE - 1, NOW)).toBe(true);
    expect(isLikelyExpired([replicateUrl], NOW - 2 * 60 * MINUTE, NOW)).toBe(true);
  });

  it('recognises replicate.delivery subdomains and replicate.com hosts', () => {
    const old = NOW - 60 * MINUTE;
    expect(isLikelyExpired(['https://pbxt.replicate.delivery/x/out.png'], old, NOW)).toBe(true);
    expect(isLikelyExpired(['https://api.replicate.com/v1/files/abc'], old, NOW)).toBe(true);
    expect(isLikelyExpired(['HTTP://REPLICATE.DELIVERY/x.png'], old, NOW)).toBe(true);
  });

  it('does not match lookalike hosts or paths', () => {
    const old = NOW - 60 * MINUTE;
    expect(isLikelyExpired(['https://example.com/replicate.delivery/x.png'], old, NOW)).toBe(false);
    expect(isLikelyExpired(['https://replicate.example.com/x.png'], old, NOW)).toBe(false);
  });

  it('expires the whole set when any value is an old Replicate URL', () => {
    expect(isLikelyExpired(['https://fal.media/a.png', replicateUrl], NOW - 60 * MINUTE, NOW)).toBe(
      true
    );
  });

  it('uses the current time by default', () => {
    expect(isLikelyExpired([replicateUrl], Date.now())).toBe(false);
    expect(isLikelyExpired([replicateUrl], Date.now() - 51 * MINUTE)).toBe(true);
  });
});

describe('getReusableValues', () => {
  const KEY = '1a-0123456789abcdef';

  it('returns the stored values when the request key matches', () => {
    expect(getReusableValues({ output: 'text', outputKey: KEY }, KEY)).toEqual(['text']);
    expect(getReusableValues({ outputs: ['a', 'b'], output: 'a', outputKey: KEY }, KEY)).toEqual([
      'a',
      'b',
    ]);
  });

  it('returns null when the request key differs', () => {
    expect(getReusableValues({ output: 'text', outputKey: KEY }, 'other-key')).toBeNull();
  });

  it('returns null when forced, even if the key matches', () => {
    expect(getReusableValues({ output: 'text', outputKey: KEY }, KEY, { forced: true })).toBeNull();
  });

  it('returns null when there is nothing stored', () => {
    expect(getReusableValues(undefined, KEY)).toBeNull();
    expect(getReusableValues({ outputKey: KEY }, KEY)).toBeNull();
    expect(getReusableValues({ output: '', outputs: [], outputKey: KEY }, KEY)).toBeNull();
  });

  it('rejects outputs without a recorded key by default', () => {
    expect(getReusableValues({ output: 'text' }, KEY)).toBeNull();
    expect(getReusableValues({ output: 'text', outputKey: '' }, KEY)).toBeNull();
    expect(getReusableValues({ output: 'text', outputKey: 123 }, KEY)).toBeNull();
  });

  it('accepts outputs without a recorded key when allowUnkeyed is set', () => {
    expect(getReusableValues({ output: 'text' }, KEY, { allowUnkeyed: true })).toEqual(['text']);
  });

  it('still compares the key when one is recorded, even with allowUnkeyed', () => {
    expect(
      getReusableValues({ output: 'text', outputKey: 'stale' }, KEY, { allowUnkeyed: true })
    ).toBeNull();
  });

  it('does not let allowUnkeyed override forced', () => {
    expect(
      getReusableValues({ output: 'text' }, KEY, { allowUnkeyed: true, forced: true })
    ).toBeNull();
  });

  it('returns null for Replicate URLs that have probably been deleted', () => {
    const data = {
      output: 'https://replicate.delivery/pbxt/abc/out.png',
      outputKey: KEY,
      lastRunAt: NOW - 51 * MINUTE,
    };

    expect(getReusableValues(data, KEY, { now: NOW })).toBeNull();
    expect(getReusableValues({ ...data, lastRunAt: undefined }, KEY, { now: NOW })).toBeNull();
  });

  it('reuses recent Replicate URLs', () => {
    const data = {
      output: 'https://replicate.delivery/pbxt/abc/out.png',
      outputKey: KEY,
      lastRunAt: NOW - 10 * MINUTE,
    };

    expect(getReusableValues(data, KEY, { now: NOW })).toEqual([data.output]);
  });

  it('reuses old outputs that do not expire', () => {
    const data = {
      output: 'https://fal.media/files/out.png',
      outputKey: KEY,
      lastRunAt: NOW - 24 * 60 * MINUTE,
    };

    expect(getReusableValues(data, KEY, { now: NOW })).toEqual([data.output]);
  });
});
