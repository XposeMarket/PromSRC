'use strict';
// Clear failure reasons for in-app browser tabs.
//
// Every failure used to surface in the gateway as "Timed out connecting to the
// Prometheus in-house browser": a frozen page, a crashed renderer and a slow
// server all looked like the desktop app was unreachable, and a page that took
// 20 s to answer failed at 12 s. These helpers turn each case into its own
// message and let slow pages keep loading instead of failing.

function seconds(ms) {
  return Math.max(1, Math.round(Number(ms || 0) / 1000));
}

/** Message for a tab whose renderer crashed, or '' when it is fine. */
function nativeTabCrashMessage(meta) {
  const crash = meta && meta.crashed;
  if (!crash) return '';
  const why = [crash.reason, crash.exitCode != null ? `exit code ${crash.exitCode}` : ''].filter(Boolean).join(', ');
  return `This tab's page crashed${why ? ` (${why})` : ''}. Reload it with browser_session(action:"open", url:"${meta.url || 'the page URL'}") before using it again.`;
}

function assertNativeTabUsable(meta) {
  const crash = nativeTabCrashMessage(meta);
  if (crash) throw new Error(crash);
}

/**
 * Race a page-bound promise (executeJavaScript, CDP input) against a deadline
 * and explain a miss in terms of the page, not the RPC connection.
 */
async function withNativePageTimeout(promise, ms, meta, what = 'the request') {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const crash = nativeTabCrashMessage(meta);
          if (crash) return reject(new Error(crash));
          const busyFor = meta?.unresponsiveSince ? Date.now() - meta.unresponsiveSince : 0;
          reject(new Error(busyFor > 0
            ? `The page is not responding: a script on it has been busy for ${seconds(busyFor)} s, so ${what} could not run. Wait, take a screenshot, or reload the tab.`
            : `The page did not answer ${what} within ${seconds(ms)} s. A long-running script is probably blocking it. Wait and retry, take a screenshot, or reload the tab.`));
        }, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const LOAD_ERRORS = {
  '-2': 'the page or the browser stopped the navigation',
  '-3': 'the navigation was replaced by another one',
  '-7': 'the server took too long to answer',
  '-20': 'the address is blocked',
  '-21': 'the network changed during the load',
  '-100': 'the server closed the connection',
  '-101': 'the connection was reset',
  '-102': 'the server refused the connection',
  '-105': "the site's address could not be found (DNS)",
  '-106': 'there is no internet connection',
  '-109': 'the address is unreachable',
  '-118': 'the connection timed out',
  '-137': 'the host name could not be resolved',
  '-200': 'the certificate is not valid for this site',
  '-201': 'the certificate date is invalid',
  '-202': 'the certificate authority is not trusted',
  '-324': 'the server sent an empty response',
};

function describeNativeLoadFailure(error, url) {
  const text = String(error?.message || error || '');
  const code = (text.match(/\((-\d+)\)/) || [])[1] || (error?.errno != null ? String(error.errno) : '');
  const reason = LOAD_ERRORS[code];
  const short = (text.match(/\bERR_[A-Z_]+/) || [])[0] || 'load error';
  return reason
    ? `Could not load ${url}: ${reason} (${short}${code ? ` ${code}` : ''}).`
    : `Could not load ${url}: ${text || short}.`;
}

/**
 * loadURL with a time budget. Slow pages are not failures: after `budgetMs`
 * the call returns { stillLoading: true } and the page keeps loading.
 * A navigation replaced by a redirect / client-side navigation (ERR_ABORTED)
 * counts as done when the tab ended up on a real page.
 */
async function loadNativeUrlWithBudget(wc, url, budgetMs) {
  let timer;
  const load = wc.loadURL(url).then(() => ({ done: true }), (error) => ({ error }));
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ stillLoading: true }), budgetMs);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([load, budget]);
    if (result.error) {
      const text = String(result.error?.message || result.error);
      const current = String(wc.getURL?.() || '');
      if (/ERR_ABORTED|\(-3\)/.test(text) && current && current !== 'about:blank') {
        return { done: true, note: `The page redirected to ${current}.` };
      }
      throw new Error(describeNativeLoadFailure(result.error, url));
    }
    if (result.stillLoading) {
      return { stillLoading: true, note: `The page is still loading after ${seconds(budgetMs)} s; it will keep loading in the background.` };
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * run_js on a page whose CSP blocks eval is retried through CDP. When that
 * retry fails (usually a script that outlives the page timeout), say so first:
 * the in-page EvalError only explains why the retry ran, and its CSP directive
 * can run to thousands of characters, which buried the real reason.
 */
function describeRunJsCdpFallbackFailure(result, error) {
  return {
    ...result,
    mode: 'cdp-fallback',
    expressionCompileError: '', // the same EvalError again; the gateway would print it
    error: `${(error && error.message) || error} (Ran through CDP because this page's Content Security Policy blocks eval.)`,
  };
}

module.exports = {
  nativeTabCrashMessage,
  describeRunJsCdpFallbackFailure,
  assertNativeTabUsable,
  withNativePageTimeout,
  describeNativeLoadFailure,
  loadNativeUrlWithBudget,
};
