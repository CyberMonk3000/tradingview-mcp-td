/**
 * Core watchlist logic.
 * Reads via DOM rows (panel auto-opened when needed). Removal uses
 * TradingView's symbols_list REST API from the page context (cookie auth),
 * mirroring the proven alerts REST pattern. Add drives the Add-symbol
 * search UI so bare tickers resolve the same way they do for a human.
 */
import { evaluate, evaluateAsync, getClient } from '../connection.js';

// TV renamed the right-rail button: current builds use data-name="base" with
// aria-label "Watchlist, details, and news"; older builds used
// data-name="base-watchlist-widget-button" / aria-label "Watchlist".
const WL_BUTTON_JS = `(document.querySelector('[data-name="base-watchlist-widget-button"]')
  || document.querySelector('[aria-label="Watchlist, details, and news"]')
  || document.querySelector('[aria-label^="Watchlist"]'))`;

const WIDGET_READY_JS = `!!(document.querySelector('[data-name="add-symbol-button"]')
  || document.querySelector('[class*="layout__area--right"] [data-symbol-full]'))`;

function _resolveWatchlistDeps(deps) {
  return {
    evaluate: deps?.evaluate || evaluate,
    evaluateAsync: deps?.evaluateAsync || evaluateAsync,
    getClient: deps?.getClient || getClient,
    delay: deps?.delay || ((ms) => new Promise((r) => setTimeout(r, ms))),
    now: deps?.now || (() => Date.now()),
  };
}

// The watchlist widget lazy-loads after the panel opens; a fixed 500ms wait
// raced it (issue #164). Poll until its Add-symbol button or rows exist.
async function ensureWatchlistOpen(maxWaitMs = 5000, deps = _resolveWatchlistDeps()) {
  const state = await deps.evaluate(`
    (function() {
      var btn = ${WL_BUTTON_JS};
      if (!btn) return { error: 'Watchlist button not found' };
      var pressed = btn.getAttribute('aria-pressed') === 'true';
      var widgetReady = ${WIDGET_READY_JS};
      if (!pressed || !widgetReady) { if (!pressed) btn.click(); return { opened: !pressed }; }
      return { opened: false, ready: true };
    })()
  `);
  if (state?.error) throw new Error(state.error);
  if (state?.ready) return { opened: false };

  const deadline = deps.now() + maxWaitMs;
  while (deps.now() < deadline) {
    const ready = await deps.evaluate(WIDGET_READY_JS);
    if (ready) return { opened: !!state?.opened };
    await deps.delay(250);
  }

  // Cold start: TradingView defers mounting the watchlist widget until the tab
  // has rendered at least once. After a fresh launch a backgrounded tab shows a
  // full-width right panel with aria-pressed=\"true\" and nothing inside it, and
  // no amount of clicking the panel button mounts it. The mount is gated on
  // document.visibilityState, so report the document visible just long enough to
  // trigger it, then restore — the widget stays mounted afterwards.
  const nudged = await deps.evaluate(`
    (function() {
      try {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: function() { return 'visible'; } });
        Object.defineProperty(document, 'hidden', { configurable: true, get: function() { return false; } });
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
        return true;
      } catch (e) { return false; }
    })()
  `);
  if (nudged) {
    const mountDeadline = deps.now() + 3000;
    let mounted = false;
    while (deps.now() < mountDeadline && !mounted) {
      await deps.delay(250);
      mounted = await deps.evaluate(WIDGET_READY_JS);
    }
    // Restore on every path: a permanently \"visible\" background tab keeps
    // TradingView doing foreground work it would otherwise skip.
    await deps.evaluate(`
      (function() {
        try { delete document.visibilityState; delete document.hidden; } catch (e) {}
        document.dispatchEvent(new Event('visibilitychange'));
        return true;
      })()
    `);
    if (mounted) return { opened: true, mounted_via: 'visibility' };
  }

  throw new Error('Watchlist panel did not become ready. Is a watchlist widget configured in the right panel?');
}

// Active watchlist metadata (id, name, symbols) read from the React fiber
// tree — needed for the REST endpoints. Approach from PR #65.
//
// Scans every node in the right panel instead of anchoring on the first
// [data-symbol-full] row. Those rows are virtualised and are absent whenever
// the tab is backgrounded, so the old probe returned null there and took
// remove() down with it. The widget's fiber state is correct regardless of
// what the row DOM happens to be showing.
async function getActiveListInfo(ev = evaluate) {
  return ev(`
    (function() {
      var panel = document.querySelector('[class*="layout__area--right"]');
      if (!panel) return null;
      var nodes = panel.querySelectorAll('*');
      for (var i = 0; i < nodes.length; i++) {
        var reactKey = Object.keys(nodes[i]).find(function(k) { return k.indexOf('__reactFiber') === 0; });
        if (!reactKey) continue;
        var fiber = nodes[i][reactKey];
        var count = 0;
        while (fiber && count < 60) {
          var props = fiber.memoizedProps;
          if (props && props.current && props.current.id && props.current.symbols) {
            var cur = props.current;
            return { id: cur.id, name: cur.name, symbols: cur.symbols || [] };
          }
          fiber = fiber.return;
          count++;
        }
      }
      return null;
    })()
  `);
}

export async function get({ _deps } = {}) {
  const deps = _resolveWatchlistDeps(_deps);
  await ensureWatchlistOpen(5000, deps);

  // Positional cell mapping (name, last, change, change%, volume) with
  // Unicode-minus normalization. The old regex classifier dropped every
  // negative value (TV renders U+2212, not ASCII '-') and all tick-notation
  // prices like 106'28'7 — issue #111.
  const data = await deps.evaluate(`
    (function() {
      function norm(t) { return t.replace(/\\u2212/g, '-').trim(); }
      var container = document.querySelector('[class*="layout__area--right"]');
      if (!container) return { symbols: [], source: 'no_container' };
      var results = [];
      var seen = {};
      var symbolEls = container.querySelectorAll('[data-symbol-full]');
      for (var i = 0; i < symbolEls.length; i++) {
        var sym = symbolEls[i].getAttribute('data-symbol-full');
        if (!sym || seen[sym]) continue;
        seen[sym] = true;
        var row = symbolEls[i].closest('[class*="row"]') || symbolEls[i].parentElement;
        var cells = row ? row.querySelectorAll('[class*="cell"], [class*="column"]') : [];
        var texts = [];
        for (var j = 0; j < cells.length; j++) texts.push(norm(cells[j].textContent));
        results.push({
          symbol: sym,
          last: texts[1] || null,
          change: texts[2] || null,
          change_percent: texts[3] || null,
          volume: texts[4] || null,
        });
      }
      return { symbols: results, source: results.length ? 'dom_rows' : 'empty' };
    })()
  `);

  const listInfo = await getActiveListInfo(deps.evaluate);

  // The row DOM is virtualised: on a backgrounded tab, and for a moment after
  // any write, the table renders empty while the list itself is untouched.
  // Returning count:0 with success:true there is worse than an error — callers
  // read it as "the watchlist is empty" and act on it. Fall back to the widget
  // state, flagged so the caller knows the quote columns aren't available.
  let symbols = data?.symbols || [];
  let source = data?.source || 'unknown';
  if (!symbols.length && listInfo?.symbols?.length) {
    symbols = listInfo.symbols.map((sym) => ({
      symbol: sym, last: null, change: null, change_percent: null, volume: null,
    }));
    source = 'fiber';
  }

  return {
    success: true,
    count: symbols.length,
    source,
    ...(listInfo && { list_id: listInfo.id, list_name: listInfo.name }),
    symbols,
  };
}

export async function add({ symbol, _deps }) {
  const deps = _resolveWatchlistDeps(_deps);
  const c = await deps.getClient();
  await ensureWatchlistOpen(5000, deps);

  const addClicked = await deps.evaluate(`
    (function() {
      var btn = document.querySelector('[data-name="add-symbol-button"]')
        || document.querySelector('[aria-label="Add symbol"]')
        || document.querySelector('[aria-label*="Add symbol"]');
      if (!btn || btn.offsetParent === null) return { found: false };
      btn.click();
      return { found: true };
    })()
  `);
  if (!addClicked?.found) throw new Error('Add symbol button not found in watchlist panel');
  await deps.delay(400);

  await c.Input.insertText({ text: symbol });
  await deps.delay(700);
  await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
  await deps.delay(400);
  await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape' });
  await deps.delay(400);

  // Verify the row actually appeared instead of reporting blind success.
  const bare = symbol.split(':').pop().toUpperCase();
  let verified = await deps.evaluate(`
    (function() {
      var rows = document.querySelectorAll('[class*="layout__area--right"] [data-symbol-full]');
      for (var i = 0; i < rows.length; i++) {
        var s = rows[i].getAttribute('data-symbol-full') || '';
        if (s.toUpperCase() === ${JSON.stringify(symbol.toUpperCase())} || s.split(':').pop().toUpperCase() === ${JSON.stringify(bare)}) return s;
      }
      return null;
    })()
  `);

  // Same virtualisation problem as get(): on a backgrounded tab the new row
  // may never paint even though the add succeeded. Reporting not_verified
  // invites a retry, and the retry double-adds. Confirm against widget state
  // before calling it a failure.
  if (!verified) {
    const info = await getActiveListInfo(deps.evaluate);
    const match = (info?.symbols || []).find((sym) =>
      sym.toUpperCase() === symbol.toUpperCase() || sym.split(':').pop().toUpperCase() === bare);
    if (match) verified = match;
  }

  return { success: !!verified, symbol, added_as: verified, action: verified ? 'added' : 'not_verified' };
}

export async function addBulk({ symbols, _deps }) {
  const results = [];
  for (const symbol of symbols) {
    try {
      const r = await add({ symbol, _deps });
      results.push({ symbol, success: r.success, added_as: r.added_as });
    } catch (err) {
      results.push({ symbol, success: false, error: err.message });
    }
  }
  const added = results.filter(r => r.success).length;
  return { success: added > 0, added, failed: results.length - added, results };
}

export async function remove({ symbols, _deps }) {
  const deps = _resolveWatchlistDeps(_deps);
  await ensureWatchlistOpen(5000, deps);
  const listInfo = await getActiveListInfo(deps.evaluate);
  if (!listInfo) throw new Error('Cannot read active watchlist metadata (React fiber probe failed)');

  // Match requested symbols (bare or EXCHANGE:SYMBOL) against the list.
  const toRemove = [];
  const skipped = [];
  for (const sym of symbols) {
    if (sym.includes(':')) {
      if (listInfo.symbols.includes(sym)) toRemove.push(sym);
      else skipped.push(sym);
    } else {
      const match = listInfo.symbols.find(s => s.split(':').pop().toUpperCase() === sym.toUpperCase());
      if (match) toRemove.push(match);
      else skipped.push(sym);
    }
  }
  if (!toRemove.length) {
    return { success: false, removed: [], skipped, error: 'No matching symbols in the active watchlist' };
  }

  // Page-context fetch — browser attaches session cookies automatically.
  const resp = await deps.evaluateAsync(`
    fetch('https://www.tradingview.com/api/v1/symbols_list/custom/' + ${JSON.stringify(listInfo.id)} + '/remove/', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify(${JSON.stringify(toRemove)}),
    })
      .then(function(r) { return r.text().then(function(t) { return { status: r.status, ok: r.ok, body: t.substring(0, 300) }; }); })
      .catch(function(e) { return { status: 0, ok: false, body: String(e) }; })
  `);

  if (!resp?.ok) {
    throw new Error(`Watchlist remove REST call failed (HTTP ${resp?.status}): ${resp?.body}`);
  }

  // The desktop widget doesn't live-sync API removals — remount it by
  // toggling the panel, then verify the rows are actually gone.
  await deps.evaluate(`(function() { var btn = ${WL_BUTTON_JS}; if (btn) btn.click(); })()`);
  await deps.delay(400);
  await deps.evaluate(`(function() { var btn = ${WL_BUTTON_JS}; if (btn) btn.click(); })()`);

  let stillPresent = toRemove;
  const deadline = deps.now() + 5000;
  while (deps.now() < deadline) {
    await deps.delay(500);
    stillPresent = await deps.evaluate(`
      (function() {
        var rows = document.querySelectorAll('[class*="layout__area--right"] [data-symbol-full]');
        var present = {};
        for (var i = 0; i < rows.length; i++) present[rows[i].getAttribute('data-symbol-full')] = true;
        return ${JSON.stringify(toRemove)}.filter(function(s) { return present[s]; });
      })()
    `) || [];
    if (stillPresent.length === 0) break;
  }

  // The rows may never repaint on a backgrounded tab, so an empty DOM probe
  // proves nothing either way. The REST call already returned 200; confirm
  // against widget state before reporting the removal unverified.
  if (stillPresent.length) {
    const after = await getActiveListInfo(deps.evaluate);
    if (after) stillPresent = toRemove.filter((sym) => after.symbols.includes(sym));
  }

  return {
    success: true, removed: toRemove, skipped,
    verified: stillPresent.length === 0,
    list_id: listInfo.id, list_name: listInfo.name, api: 'rest',
  };
}
