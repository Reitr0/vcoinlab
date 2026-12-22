// dappRpcRouter.js — v3.1 (2026-12-19) — SECURITY HARDENED
import { allHandlers } from '@features/dapps/handlers';
import { CHAIN_ID_TO_FAMILY } from '@src/shared/config/chain/constants';
import { networkStore } from '@features/network/state/networkStore';
import { getBytes } from 'ethers';
import axios from 'axios';

// Explicitly blocked high-risk methods (raw blind signing)
const BLOCKED_METHODS = new Set([
  'eth_sign',
]);

// Methods that require valid origin + connected permission + account match
const PRIVILEGED_METHODS = new Set([
  'eth_sendTransaction',
  'personal_sign',
  'eth_signTypedData_v4',
  'eth_signTypedData_v3',
  'eth_signTypedData',
  'wallet_switchEthereumChain',
  'wallet_addEthereumChain',
]);

function simplifyError(e) {
  const msg = String(e?.message || e || '').toLowerCase();
  if (msg.includes('insufficient funds') || msg.includes('insufficient balance')) return new Error('Insufficient funds');
  if (msg.includes('user rejected') || msg.includes('user denied')) return new Error('Transaction rejected in wallet.');
  if (msg.includes('out of gas') || msg.includes('gas required exceeds')) return new Error('Transaction would fail.');
  if (msg.includes('nonce too low') || msg.includes('nonce has already')) return new Error('Nonce conflict. Try again.');
  if (msg.includes('execution reverted') || msg.includes('revert')) return new Error('Transaction reverted.');
  if (msg.includes('timeout') || msg.includes('network')) return new Error('Network error. Try again.');
  const raw = String(e?.message || e || '');
  return new Error(raw.length > 100 ? raw.substring(0, 100) + '...' : raw);
}

// Derive safe origin from native URL context (not from JS message)
function safeOrigin(nativeOrigin) {
  if (!nativeOrigin || typeof nativeOrigin !== 'string') return '';
  try {
    const u = new URL(nativeOrigin);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

function isHttpsUrl(url) {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function makeDappRpcRouter(deps) {
  const { walletStore, sitePermissions, getActiveAddress, getActiveChainId, PROVIDER_ID, confirmDialog } = deps;

  return async function routeRpc(payload, { origin: rawOrigin }) {
    const method = payload?.method;
    const params = payload?.params || [];
    const chainId = getActiveChainId();
    const activeAddr = getActiveAddress();
    const origin = safeOrigin(rawOrigin);

    // SECURITY: hard-block dangerous blind-signing methods
    if (BLOCKED_METHODS.has(method)) {
      console.warn('[DApp RPC] BLOCKED dangerous method:', method, origin);
      throw new Error('eth_sign is disabled for security. Use personal_sign or eth_signTypedData_v4.');
    }

    // SECURITY: privileged methods require valid origin
    if (PRIVILEGED_METHODS.has(method)) {
      if (!origin) {
        console.warn('[DApp RPC] BLOCKED: privileged method without valid origin:', method);
        throw new Error('Invalid origin');
      }
    }

    const perm = sitePermissions.get(origin) || { connected: false, address: null };

    // SECURITY: privileged methods require connected permission + matching account
    if (PRIVILEGED_METHODS.has(method)) {
      if (!perm.connected) {
        console.warn('[DApp RPC] BLOCKED: not connected:', method, origin);
        throw new Error('Site not connected. Please connect first.');
      }
      if (
        perm.address &&
        activeAddr &&
        perm.address.toLowerCase() !== activeAddr.toLowerCase()
      ) {
        console.warn('[DApp RPC] BLOCKED: address mismatch:', method);
        throw new Error('Account mismatch. Please reconnect.');
      }
    }

    const ctx = {
      ...deps,
      chainId,
      activeAddr,
      origin,
      perm,
      jsEmit: (evt, data) => `
        (function(){
          var p = Array.isArray(window.ethereum?.providers)
            ? window.ethereum.providers.find(x => x && x.providerId === '${PROVIDER_ID}')
            : (window.ethereum?.providerId === '${PROVIDER_ID}' ? window.ethereum : null);
          if (p && typeof p._emitEvent === 'function') {
            try { p._emitEvent(${JSON.stringify(evt)}, ${JSON.stringify(data)}); } catch(e){}
          }
        })();
      `,
      jsSyncState: (state) => `
        (function(){
          var p = Array.isArray(window.ethereum?.providers)
            ? window.ethereum.providers.find(x => x && x.providerId === '${PROVIDER_ID}')
            : (window.ethereum?.providerId === '${PROVIDER_ID}' ? window.ethereum : null);
          if (p && typeof p._syncState === 'function') {
            try {
              p._syncState(${JSON.stringify(state)});
            } catch(e){}
          }
        })();
      `,
    };

    try {
      // ── Inline personal_sign handler (EIP-191 only) ──
      if (method === 'personal_sign') {
        const isAddr = (v) => /^0x[0-9a-fA-F]{40}$/.test(v);
        const [a, b] = params;
        let from, msgData;
        if (isAddr(b)) { msgData = a; from = b; }
        else if (isAddr(a)) { from = a; msgData = b; }
        else { msgData = a; from = activeAddr; }

        if (!from || !activeAddr || from.toLowerCase() !== activeAddr.toLowerCase()) {
          throw new Error('Signing address does not match connected account');
        }

        if (!confirmDialog) throw new Error('Confirm dialog not available');

        const preview = (() => {
          const s = String(msgData ?? '');
          if (s.startsWith('0x')) {
            try {
              return Buffer.from(s.slice(2), 'hex').toString('utf8').slice(0, 300);
            } catch {
              return s.slice(0, 120);
            }
          }
          return s.slice(0, 300);
        })();

        const ok = await confirmDialog(
          'Sign Message (EIP-191)',
          `${origin}\n\nAccount: ${from}\n\nMessage:\n${preview}`
        );
        if (!ok) throw new Error('User rejected');

        const chain = CHAIN_ID_TO_FAMILY[chainId];
        const inst = chain ? walletStore.instances?.[chain] : null;
        if (!inst?._wallet || inst._wallet.address.toLowerCase() !== from.toLowerCase()) {
          throw new Error('No matching active wallet for current chain. Try reconnecting.');
        }

        const isHex = String(msgData).startsWith('0x');
        const msgBytes = isHex ? getBytes(msgData) : msgData;
        return await inst._wallet.signMessage(msgBytes);
      }

      // ── All other handlers ──
      const handlers = allHandlers(ctx);
      if (handlers[method]) return await handlers[method](params);

      // ── RPC Proxy Fallback (read-only methods only) ──
      if (PRIVILEGED_METHODS.has(method)) {
        throw new Error('Unhandled privileged method: ' + method);
      }

      const family = CHAIN_ID_TO_FAMILY[chainId] || 'ethereum';
      const netConfig = networkStore.getConfig(family);
      const rpcUrl = netConfig?.rpc;
      if (!rpcUrl || !isHttpsUrl(rpcUrl)) {
        throw new Error('No secure HTTPS RPC configured for chain: ' + family);
      }

      const { data } = await axios.post(
        rpcUrl,
        { jsonrpc: '2.0', id: 1, method, params },
        { timeout: 15000 }
      );

      if (data?.error) throw new Error(data.error.message || 'RPC error');
      return data?.result;
    } catch (e) {
      console.warn('[DApp RPC]', method, 'error:', String(e?.message || '').substring(0, 150));
      throw simplifyError(e);
    }
  };
}