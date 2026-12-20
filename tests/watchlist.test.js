/**
 * Tests for src/core/watchlist.js.
 *
 * Focus: the right panel's symbol rows are virtualised, so on a backgrounded
 * tab (and briefly after any write) they are absent while the list itself is
 * intact. Every read path used to believe the empty DOM. These cover the
 * fallbacks to the widget's own fiber state, plus the cold-start mount.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { get, add, remove } from '../src/core/watchlist.js';

const LIST = { id: '359296934', name: 'ORB Today', symbols: ['NASDAQ:PANW', 'NYSE:NKE', 'NASDAQ:MU'] };

/**
 * Build a _deps bundle. The page-context expressions are plain strings, so the
 * stub dispatches on distinctive fragments of each one.
 *   domRows     — what the virtualised row scrape returns ([] = backgrounded)
 *   fiberList   — what the widget's fiber state holds (null = not mounted)
 *   widgetReady — whether the Add-symbol button / rows exist up front
 *   mountsOnNudge — whether the visibility nudge mounts the widget
 */
function makeDeps({ domRows = [], fiberList = LIST, widgetReady = true, mountsOnNudge = false, panelPressed = true } = {}) {
  const state = { ready: widgetReady, fiber: fiberList, rows: domRows, nudged: false, reverted: false, clicks: 0, typed: [] };

  const evaluate = async (expr) => {
    const e = String(expr);
    if (e.includes('delete document.visibilityState')) { state.reverted = true; return true; }
    if (e.includes("Object.defineProperty(document, 'visibilityState'")) {
      state.nudged = true;
      if (mountsOnNudge) { state.ready = true; if (!state.fiber) state.fiber = LIST; }
      return true;
    }
    if (e.trim().startsWith('!!(')) return state.ready;
    if (e.includes('Watchlist button not found')) {
      if (!panelPressed) { state.clicks++; return { opened: true }; }
      return state.ready ? { opened: false, ready: true } : { opened: false };
    }
    if (e.includes('__reactFiber')) return state.fiber;
    if (e.includes('function norm(t)')) {
      return { symbols: state.rows, source: state.rows.length ? 'dom_rows' : 'empty' };
    }
    if (e.includes('var present = {}')) return [];                 // remove: DOM probe inconclusive
    if (e.includes("rows[i].getAttribute('data-symbol-full') || ''")) {
      const want = state.rows.map((r) => r.symbol || r);
      return want.length ? want[0] : null;                          // add: DOM verify
    }
    if (e.includes('found: false')) { state.clicks++; return { found: true }; }
    if (e.includes('btn.click()')) return true;                     // remount toggle
    throw new Error('unstubbed evaluate: ' + e.slice(0, 80));
  };

  let clock = 0;
  const deps = {
    now: () => clock,
    evaluate,
    evaluateAsync: async () => ({ status: 200, ok: true, body: '[]' }),
    getClient: async () => ({
      Input: {
        insertText: async ({ text }) => { state.typed.push(text); },
        dispatchKeyEvent: async () => {},
      },
    }),
    delay: async (ms) => { clock += ms || 1; },
    _state: state,
  };
  return deps;
}

describe('get() — virtualised rows', () => {
  it('uses the DOM rows when they are rendered', async () => {
    const rows = [{ symbol: 'NASDAQ:PANW', last: '487.45' }];
    const r = await get({ _deps: makeDeps({ domRows: rows }) });
    assert.equal(r.source, 'dom_rows');
    assert.equal(r.count, 1);
    assert.equal(r.list_name, 'ORB Today');
  });

  it('falls back to fiber state instead of reporting an empty watchlist', async () => {
    const r = await get({ _deps: makeDeps({ domRows: [] }) });
    assert.equal(r.source, 'fiber');
    assert.equal(r.count, 3);
    assert.deepEqual(r.symbols.map((s) => s.symbol), LIST.symbols);
    assert.equal(r.symbols[0].last, null);      // quotes genuinely unavailable
    assert.equal(r.list_name, 'ORB Today');
  });

  it('still reports empty when the list really is empty', async () => {
    const r = await get({ _deps: makeDeps({ domRows: [], fiberList: { ...LIST, symbols: [] } }) });
    assert.equal(r.count, 0);
    assert.notEqual(r.source, 'fiber');
  });
});

describe('add() — verification', () => {
  it('does not report not_verified when the row has not painted but the add worked', async () => {
    const deps = makeDeps({ domRows: [], fiberList: { ...LIST, symbols: [...LIST.symbols, 'AMEX:SPY'] } });
    const r = await add({ symbol: 'SPY', _deps: deps });
    assert.equal(r.success, true);
    assert.equal(r.action, 'added');
    assert.equal(r.added_as, 'AMEX:SPY');
  });

  it('still reports not_verified when the symbol is genuinely absent', async () => {
    const r = await add({ symbol: 'NOPE', _deps: makeDeps({ domRows: [] }) });
    assert.equal(r.success, false);
    assert.equal(r.action, 'not_verified');
  });
});

describe('remove() — backgrounded tab', () => {
  it('works when the row DOM is empty (previously threw on the fiber probe)', async () => {
    const deps = makeDeps({ domRows: [], fiberList: LIST });
    const r = await remove({ symbols: ['MU'], _deps: deps });
    assert.equal(r.success, true);
    assert.deepEqual(r.removed, ['NASDAQ:MU']);
    assert.equal(r.list_name, 'ORB Today');
  });

  it('verifies against fiber state when the DOM probe cannot confirm', async () => {
    // fiber after removal no longer lists MU -> verified true despite empty DOM
    const deps = makeDeps({ domRows: [], fiberList: { ...LIST, symbols: ['NASDAQ:PANW', 'NYSE:NKE'] } });
    const r = await remove({ symbols: ['NASDAQ:MU'], _deps: deps });
    assert.equal(r.skipped.length, 1);           // MU already gone from the list
    assert.equal(r.success, false);              // nothing matched to remove
  });
});

describe('ensureWatchlistOpen() — cold start', () => {
  it('mounts via the visibility nudge and always reverts it', async () => {
    const deps = makeDeps({ widgetReady: false, fiberList: null, mountsOnNudge: true });
    const r = await get({ _deps: deps });
    assert.equal(deps._state.nudged, true);
    assert.equal(deps._state.reverted, true, 'visibility spoof must be reverted');
    assert.equal(r.count, 3);
  });

  it('reverts the spoof even when the mount fails, then throws', async () => {
    const deps = makeDeps({ widgetReady: false, fiberList: null, mountsOnNudge: false });
    await assert.rejects(() => get({ _deps: deps }), /did not become ready/);
    assert.equal(deps._state.nudged, true);
    assert.equal(deps._state.reverted, true, 'visibility spoof must be reverted on the failure path too');
  });
});
