// src/features/browser/services/rpcHandlers/txHandlers.js
import { Interface, formatEther, parseEther } from 'ethers';

const isHex = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v);
const isNil = (v) => v == null || v === '';

const ERC20_ABI = new Interface([
  'function approve(address spender, uint256 amount)',
  'function transfer(address to, uint256 amount)',
  'function transferFrom(address from, address to, uint256 amount)',
]);

function describeCalldata(data) {
  if (!data || data === '0x') return null;
  try {
    const parsed = ERC20_ABI.parseTransaction({ data });
    if (!parsed) return `Raw calldata (${String(data).slice(0, 10)}...)`;
    if (parsed.name === 'approve') {
      const [spender, amount] = parsed.args;
      const isUnlimited = BigInt(amount) >= (1n << 128n);
      return `APPROVE spender=${spender} amount=${isUnlimited ? 'UNLIMITED ⚠️' : amount.toString()}`;
    }
    if (parsed.name === 'transfer') {
      const [to, amount] = parsed.args;
      return `TRANSFER to=${to} rawAmount=${amount.toString()}`;
    }
    if (parsed.name === 'transferFrom') {
      const [src, dst, amount] = parsed.args;
      return `TRANSFER_FROM from=${src} to=${dst} rawAmount=${amount.toString()}`;
    }
    return `${parsed.name}(${parsed.args.join(', ')})`;
  } catch {
    return `Contract call selector ${String(data).slice(0, 10)}`;
  }
}

/** value: hex -> bigint (wei); decimal with "." -> parseEther; plain integer string -> wei bigint */
function toWeiValue(v) {
  if (isNil(v)) return undefined;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  const s = String(v).trim();
  if (isHex(s)) return BigInt(s);
  if (s.includes('.')) return parseEther(s);
  return BigInt(s);
}

/** fee / gas / nonce fields: hex -> bigint; integer string/number -> bigint */
function toBigInt(v) {
  if (isNil(v)) return undefined;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  const s = String(v).trim();
  return isHex(s) ? BigInt(s) : BigInt(s);
}

/** Rebuild a dapp tx into an ethers-compatible request */
function normalizeDappTx(dappTx) {
  const t = { ...dappTx };

  const req = {
    from: t.from ?? undefined,
    to: t.to ?? undefined,
    data: isNil(t.data) ? undefined : t.data,
    value: toWeiValue(t.value),
    gasLimit: toBigInt(t.gas ?? t.gasLimit),
    nonce: toBigInt(t.nonce),
  };

  let typeNorm;
  if (!isNil(t.type)) {
    typeNorm = isHex(t.type) ? parseInt(t.type, 16) : Number(t.type);
  }

  if (typeNorm === 2) {
    req.type = 2;
    req.maxFeePerGas = toBigInt(t.maxFeePerGas);
    req.maxPriorityFeePerGas = toBigInt(t.maxPriorityFeePerGas);
  } else if (typeNorm === 0 || typeNorm === undefined) {
    if (typeNorm === 0) req.type = 0;
    req.gasPrice = toBigInt(t.gasPrice);
  } else {
    req.type = typeNorm;
  }

  return req;
}

export const txHandlers = (ctx) => ({
  async eth_sendTransaction(params) {
    const { walletStore, chainId, activeAddr, confirmDialog, perm, origin } = ctx;
    const tx = params?.[0] || {};

    if (!confirmDialog) throw new Error('Confirm dialog not available');
    if (!perm?.connected) throw new Error('Site not connected');

    if (!tx?.from) throw new Error('Invalid tx');
    if (!activeAddr || activeAddr.toLowerCase() !== String(tx.from).toLowerCase()) {
      throw new Error('Invalid from address');
    }
    if (perm.address && perm.address.toLowerCase() !== String(tx.from).toLowerCase()) {
      throw new Error('Account mismatch');
    }

    const toLabel = tx.to || (ctx.t ? ctx.t('dappConfirm.contract') : '(contract)');
    const amountEth = (() => {
      try {
        return tx.value ? formatEther(toWeiValue(tx.value)) : '0';
      } catch {
        return '0';
      }
    })();

    const callSummary = describeCalldata(tx.data);
    const t = ctx.t || ((k, fb) => fb || k);
    const siteLabel = origin || 'Unknown site';

    const ok = await confirmDialog(
      t('dappConfirm.sendTransaction', 'Send transaction'),
      [
        siteLabel,
        `${t('dappConfirm.from', 'From')}: ${tx.from}`,
        `${t('dappConfirm.to', 'To')}: ${toLabel}`,
        `${t('dappConfirm.amount', 'Amount')}: ${amountEth}`,
        callSummary ? `Call: ${callSummary}` : null,
      ]
        .filter(Boolean)
        .join('\n')
    );
    if (!ok) throw new Error('User rejected');

    const normalized = normalizeDappTx(tx);

    if (typeof walletStore.sendDappsTransaction === 'function') {
      return await walletStore.sendDappsTransaction(normalized, chainId);
    }
    return await walletStore.sendTransaction(normalized, chainId);
  },

  async eth_estimateGas(params) {
    const { walletStore, chainId, activeAddr } = ctx;
    const normalized = normalizeDappTx(params?.[0] || {});
    if (!normalized.from && activeAddr) {
      normalized.from = activeAddr;
    }
    const gas = await walletStore.estimateGas(normalized, chainId);
    return '0x' + BigInt(gas ?? 0).toString(16);
  },

  async eth_call(params) {
    const { walletStore, chainId, activeAddr } = ctx;
    const normalized = normalizeDappTx(params?.[0] || {});
    if (!normalized.from && activeAddr) {
      normalized.from = activeAddr;
    }
    return await walletStore.call(normalized, chainId);
  },
});