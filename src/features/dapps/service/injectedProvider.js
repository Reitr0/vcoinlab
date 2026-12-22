// src/features/browser/services/injectedProvider.js
export function buildInjectedProviderScript(meta) {
  const { PROVIDER_ID, PROVIDER_NAME, PROVIDER_LOGO } = meta;

  return `
(function () {
  if (window.__VP_INJECTED__) return;
  window.__VP_INJECTED__ = true;

  const pending = Object.create(null);
  const listeners = Object.create(null);
  let _reqId = 1;

  function sendToNative(msg) {
    try { window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(msg)); }
    catch (e) { console.warn('Failed to send message to native:', e); }
  }

  function emit(evt, payload) {
    (listeners[evt] || []).forEach(fn => { try { fn(payload); } catch (e) {} });
    try { document.dispatchEvent(new CustomEvent('vpocket:' + evt, { detail: payload })); } catch (e) {}
  }

  function normalizeError(err) {
    var msg = '';
    if (err && typeof err === 'object') {
      msg = err.message || err.reason || JSON.stringify(err);
    } else {
      msg = String(err || 'Rejected');
    }
    if (msg.length <= 80) return { code: err?.code || 4001, message: msg };
    return { code: err?.code || 4001, message: msg.substring(0, 80) + '...' };
  }

  const provider = {
    providerId: '${PROVIDER_ID}',
    name: '${PROVIDER_NAME}',
    logo: '${PROVIDER_LOGO}',
    is${PROVIDER_NAME}: true,
    isVCOIN: true,
    isMetaMask: false,
    selectedAddress: null,
    chainId: '0x1',
    _isReady: true,
    _initialized: true,

    isConnected() {
      return !!this.selectedAddress;
    },

    request: function (args) {
      const id = String(_reqId++);
      const base = (args && typeof args === 'object') ? args : { method: String(args || '') };
      const method = base.method;
      const clonedParams = Array.isArray(base.params) ? base.params.slice() : base.params;

      if (
        (method === 'eth_estimateGas' || method === 'eth_call' || method === 'eth_sendTransaction') &&
        Array.isArray(clonedParams) &&
        clonedParams[0] &&
        typeof clonedParams[0] === 'object'
      ) {
        clonedParams[0] = Object.assign({}, clonedParams[0]);
        if (!clonedParams[0].from && provider.selectedAddress) {
          clonedParams[0].from = provider.selectedAddress;
        }
      }

      if (method === 'personal_sign' && Array.isArray(clonedParams)) {
        var isEthAddr = function (v) { return /^0x[0-9a-fA-F]{40}$/.test(v); };
        if (clonedParams.length >= 2 && isEthAddr(clonedParams[0]) && !isEthAddr(clonedParams[1])) {
          clonedParams.reverse();
        } else if (clonedParams.length === 1 && provider.selectedAddress) {
          clonedParams.push(provider.selectedAddress);
        }
      }

      return new Promise(function (resolve, reject) {
        pending[id] = { resolve, reject };
        sendToNative({
          type: 'provider_request',
          id,
          payload: { method, params: clonedParams },
          origin: location.origin,
        });
        setTimeout(function () {
          if (pending[id]) {
            pending[id].reject(normalizeError({ code: -32002, message: 'Wallet timeout' }));
            delete pending[id];
          }
        }, 120000);
      });
    },

    send: function (methodOrPayload, cbOrArgs) {
      if (typeof methodOrPayload === 'string') {
        return this.request({ method: methodOrPayload, params: cbOrArgs });
      }
      const payload = methodOrPayload || {};
      const callback = cbOrArgs;
      this.request({ method: payload.method, params: payload.params }).then(
        (result) => callback && callback(null, { id: payload.id, jsonrpc: '2.0', result }),
        (err) => callback && callback(err, { id: payload.id, jsonrpc: '2.0', error: err })
      );
    },
    sendAsync: function (payload, callback) { return this.send(payload, callback); },

    on(evt, cb) { (listeners[evt] = listeners[evt] || []).push(cb); return this; },
    once(evt, cb) { const w = (v) => { try { cb(v); } finally { this.removeListener(evt, w); } }; return this.on(evt, w); },
    removeListener(evt, cb) { listeners[evt] = (listeners[evt] || []).filter(f => f !== cb); return this; },
    removeAllListeners(evt) { if (evt) delete listeners[evt]; else Object.keys(listeners).forEach(k => delete listeners[k]); return this; },

    _handleResponse(id, ok, result) {
      const p = pending[id];
      if (!p) return;
      ok ? p.resolve(result) : p.reject(normalizeError(result));
      delete pending[id];
    },
    _emitEvent(evt, payload) { emit(evt, payload); },
    _syncState(state) {
      if (state && typeof state === 'object') {
        if ('selectedAddress' in state) this.selectedAddress = state.selectedAddress;
        if ('chainId' in state) this.chainId = state.chainId;
      }
    },
    enable() { return this.request({ method: 'eth_requestAccounts' }); },
    autoRefreshOnNetworkChange: false,
  };

  // EIP-6963
  try {
    var vpInfo = {
      uuid: 'd1d9c1e7-6aa0-4466-9b93-7c0e8b2a',
      name: '${PROVIDER_NAME}',
      icon: '${PROVIDER_LOGO}',
      rdns: 'app.vpocket.wallet',
    };
    var announceProvider = function () {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: Object.freeze({ info: Object.freeze(vpInfo), provider: provider }),
      }));
    };
    window.addEventListener('eip6963:requestProvider', announceProvider);
    setTimeout(announceProvider, 0);
    setTimeout(announceProvider, 100);
    setTimeout(announceProvider, 500);
  } catch (e) {}

  if (!window.ethereum) {
    window.ethereum = provider;
  } else {
    if (!Array.isArray(window.ethereum.providers)) {
      window.ethereum.providers = [window.ethereum];
    }
    if (!window.ethereum.providers.find(p => p && p.providerId === provider.providerId)) {
      window.ethereum.providers.push(provider);
    }
    if (!window.ethereum._initialized) {
      window.ethereum = provider;
    }
  }

  window.web3 = window.web3 || {};
  window.web3.currentProvider = provider;
  window.dispatchEvent(new Event('ethereum#initialized'));
})();
`;
}