// src/features/browser/services/rpcHandlers/signHandlers.js
export const signHandlers = (ctx) => ({
  /**
   * eth_sign — disabled for security (raw digest signing enables blind tx phishing)
   */
  async eth_sign() {
    throw new Error('eth_sign is disabled for security. Use personal_sign or eth_signTypedData_v4.');
  },

  async personal_sign(params) {
    const { walletStore, chainId, activeAddr, confirmDialog, perm, origin } = ctx;
    const isAddr = (v) => /^0x[0-9a-fA-F]{40}$/.test(v);
    const [a, b] = params;
    let msg, from;
    if (isAddr(b)) { msg = a; from = b; }
    else if (isAddr(a)) { from = a; msg = b; }
    else { msg = a; from = activeAddr; }

    if (!confirmDialog) throw new Error('Confirm dialog not available');
    if (!perm?.connected) throw new Error('Site not connected');
    if (!activeAddr || activeAddr.toLowerCase() !== String(from).toLowerCase()) {
      throw new Error('Invalid from address');
    }
    if (perm.address && perm.address.toLowerCase() !== String(from).toLowerCase()) {
      throw new Error('Account mismatch');
    }

    const siteLabel = origin || 'Unknown site';
    const preview = (() => {
      const s = String(msg ?? '');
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
      'Sign message',
      `${siteLabel}\n\nAccount: ${from}\n\nMessage:\n${preview}`
    );
    if (!ok) throw new Error('User rejected');

    const isHex = String(msg).startsWith('0x');
    const rawMsg = isHex ? msg : '0x' + Buffer.from(String(msg), 'utf8').toString('hex');

    const { signature } = await walletStore.signPersonalMessage(from, rawMsg, chainId);
    return signature;
  },

  async eth_signTypedData_v4(params) {
    const { walletStore, chainId, confirmDialog, perm, origin, activeAddr } = ctx;
    const isAddr = (v) => /^0x[0-9a-fA-F]{40}$/.test(v);
    let from = params[0], typed = params[1];
    if (!isAddr(from) && isAddr(typed)) [from, typed] = [typed, from];

    if (!confirmDialog) throw new Error('Confirm dialog not available');
    if (!perm?.connected) throw new Error('Site not connected');
    if (!activeAddr || activeAddr.toLowerCase() !== String(from).toLowerCase()) {
      throw new Error('Invalid from address');
    }
    if (perm.address && perm.address.toLowerCase() !== String(from).toLowerCase()) {
      throw new Error('Account mismatch');
    }

    const typedJson = typeof typed === 'string' ? typed : JSON.stringify(typed);
    let parsed;
    try {
      parsed = JSON.parse(typedJson);
    } catch {
      throw new Error('Invalid EIP-712 typed data JSON');
    }

    const domainChainId = parsed?.domain?.chainId;
    if (domainChainId != null && Number(domainChainId) !== Number(chainId)) {
      throw new Error(`TypedData chainId (${domainChainId}) does not match active chain (${chainId})`);
    }

    const isPermitLike =
      String(parsed?.primaryType || '').toLowerCase().includes('permit') ||
      (parsed?.message && ('spender' in parsed.message || 'permitted' in parsed.message));

    const header = isPermitLike
      ? 'Sign Permit / Token Allowance (EIP-712)'
      : 'Sign typed data (EIP-712)';

    const summary = [
      origin || 'Unknown site',
      `Account: ${from}`,
      `PrimaryType: ${parsed?.primaryType || 'Unknown'}`,
      `VerifyingContract: ${parsed?.domain?.verifyingContract || 'N/A'}`,
      isPermitLike ? '⚠️ This signature can grant token spending permission.' : null,
      `Message:\n${JSON.stringify(parsed?.message || {}, null, 2).slice(0, 500)}`,
    ]
      .filter(Boolean)
      .join('\n');

    const ok = await confirmDialog(header, summary);
    if (!ok) throw new Error('User rejected');

    return await walletStore.signTypedDataV4(from, typedJson, chainId);
  },
});