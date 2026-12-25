/* TabPage Renamer - server API wrapper */
(function () {
  'use strict';
  async function request(url, opts) {
    let res;
    try {
      // X-TPR is a custom header: a cross-origin page cannot set it without
      // a CORS preflight, which the server never approves. This is what
      // stops other websites from driving the local rename API.
      res = await fetch(url, {
        ...opts,
        headers: { 'X-TPR': '1', ...((opts && opts.headers) || {}) },
      });
    } catch (e) {
      throw new Error('Server unreachable');
    }
    let data;
    try { data = await res.json(); } catch { data = {}; }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }
  const api = {
    info: () => request('/api/info'),
    updateCheck: (force) => request('/api/update-check' + (force ? '?force=1' : '')),
    updateApply: () => request('/api/update-apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }),
    list: (p) => request('/api/list?path=' + encodeURIComponent(p)),
    stat: (p) => request('/api/stat?path=' + encodeURIComponent(p)),
    pick: (type) => request('/api/pick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type }),
    }),
    rename: (items) => request('/api/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
    }),
    locate: (items, roots, timeout) => request('/api/locate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, roots, timeout }),
    }),
  };
  window.TPR_API = api;
})();
