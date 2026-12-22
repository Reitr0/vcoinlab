// src/features/wallet/api/evmWallet.js
import { ethers, formatEther, formatUnits, getBytes, parseEther, parseUnits, Transaction, Wallet } from 'ethers';

import { BaseWallet } from '@src/features/wallet/blockchain/signers/baseWallet';
import { WalletError } from '@src/features/wallet/blockchain/type/types';
import { etherToWei, ONE_GWEI, percentOf, unitToWei, weiToEth, weiToUnit, ZERO } from '@src/shared/lib/math/evmMath';
import { CHAIN_ID_TO_FAMILY } from '@src/shared/config/chain/constants';
import logService from '@src/shared/infra/log/logService';

const ERC20_IFACE = new ethers.Interface([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function transfer(address,uint256) returns (bool)',
]);

export default class EvmWallet extends BaseWallet {
  constructor(deps) {
    super();
    this.deps = deps;
    this.provider = this.deps.provider;
    this._index = 0;
    this._wallet = null;
    this._tokens = new Map();
  }

  /* ----------------------------- Token registry ----------------------------- */

  async registerToken(meta) {
    const addr = String(meta.address || '').toLowerCase();
    if (!addr || !addr.startsWith('0x') || addr.length !== 42) {
      throw new WalletError('INVALID_TOKEN', 'registerToken requires a valid ERC-20 address');
    }
    this._tokens.set(addr, {
      address: meta.address,
      symbol: meta.symbol ?? '',
      decimals: Number(meta.decimals ?? 18),
      name: meta.name ?? '',
    });
  }

  unregisterToken(tokenAddress) {
    const addr = String(tokenAddress || '').toLowerCase();
    this._tokens.delete(addr);
  }

  listTokens() {
    return Array.from(this._tokens.values());
  }

  async #resolveTokenMeta(tokenAddress, { allowLazy = true } = {}) {
    const addr = String(tokenAddress || '').toLowerCase();
    if (!addr || !addr.startsWith('0x') || addr.length !== 42) {
      throw new WalletError('INVALID_TOKEN', 'Invalid ERC-20 token address');
    }

    let meta = this._tokens.get(addr);
    if (meta) return meta;
    if (!allowLazy) throw new WalletError('UNKNOWN_TOKEN', 'Token not registered');

    const c = new ethers.Contract(tokenAddress, ERC20_IFACE.fragments, this.provider);
    const [dec, sym] = await Promise.all([c.decimals(), c.symbol()]);
    return { address: tokenAddress, symbol: sym, decimals: Number(dec) };
  }

  /* --------------------------------- Info ---------------------------------- */

  info() {
    const { chainId, explorerBaseUrl, label, symbol, decimals, networkLogoUrl } = this.deps;
    return {
      chainId,
      kind: CHAIN_ID_TO_FAMILY[chainId],
      label: label ?? String(chainId),
      symbol,
      decimals,
      explorerBaseUrl,
      networkLogoUrl,
    };
  }

  capabilities() {
    return {
      nativeTransfer: true,
      tokenTransfer: true,
      contractCall: true,
      psbt: false,
      messageSign: ['personal', 'typedData'],
    };
  }

  /* ------------------------------- Accounts -------------------------------- */

  async getBlockNumber() {
    return await this.provider.getBlockNumber();
  }

  async estimateGas(tx) {
    await this.#ensureWallet();
    if (!tx?.to) throw new WalletError('INVALID_TX', 'estimateGas requires tx.to');
    try {
      const est = await this.provider.estimateGas({
        ...tx,
        from: tx.from || this._wallet.address,
      });
      return ethers.toBigInt(est).toString();
    } catch (e) {
      throw new WalletError('GAS_ESTIMATE_FAILED', e?.reason || e?.message);
    }
  }

  async call(tx) {
    await this.#ensureWallet();
    if (!tx?.to) throw new WalletError('INVALID_TX', 'call requires tx.to');
    try {
      return await this.provider.call({
        ...tx,
        from: tx.from || this._wallet.address,
      });
    } catch (e) {
      throw new WalletError('CALL_FAILED', e?.reason || e?.message);
    }
  }

  async signPersonalMessage(address, message) {
    await this.#ensureWallet();
    if (this._wallet.address.toLowerCase() !== String(address).toLowerCase()) {
      throw new WalletError('INVALID_FROM', 'Signer address mismatch');
    }
    return await this._wallet.signMessage(getBytes(message));
  }

  async signTypedDataV4(address, typedJson) {
    await this.#ensureWallet();
    if (this._wallet.address.toLowerCase() !== String(address).toLowerCase()) {
      throw new WalletError('INVALID_FROM', 'Signer address mismatch');
    }
    const parsed = JSON.parse(typedJson);
    const domain = parsed.domain || {};
    const types = parsed.types || {};
    const value = parsed.message || parsed.value || {};
    return await this._wallet.signTypedData(domain, types, value);
  }

  async sendTransaction(tx) {
    await this.#ensureWallet();
    if (tx?.from && String(tx.from).toLowerCase() !== this._wallet.address.toLowerCase()) {
      throw new WalletError('INVALID_FROM', 'Signer address mismatch');
    }
    try {
      const txReq = {
        ...tx,
        from: undefined,
        value: tx.value ? BigInt(tx.value) : BigInt(0),
      };
      const response = await this._wallet.sendTransaction(txReq);
      return response.hash;
    } catch (e) {
      throw new WalletError('TX_SEND_FAILED', e?.reason || e?.message);
    }
  }

  async sendDappsTransaction(tx) {
    await this.#ensureWallet();
    if (tx?.from && String(tx.from).toLowerCase() !== this._wallet.address.toLowerCase()) {
      throw new WalletError('INVALID_FROM', 'Signer address mismatch');
    }
    try {
      const chainId = this.deps.chainId;
      const isSLX = chainId === 781234 || chainId === '781234' || chainId === 'slx';

      let txReq = { ...tx, from: undefined };
      if (isSLX) {
        txReq.type = 0;
        delete txReq.maxFeePerGas;
        delete txReq.maxPriorityFeePerGas;

        if (!txReq.gasPrice) {
          try {
            const fd = await this.provider.getFeeData();
            txReq.gasPrice = fd.gasPrice ?? BigInt(1000000000);
          } catch {
            txReq.gasPrice = BigInt(1000000000);
          }
        }

        if (!txReq.gasLimit && !txReq.gas) {
          try {
            const est = await this.provider.estimateGas({ ...txReq, from: this._wallet.address });
            txReq.gasLimit = (BigInt(est) * BigInt(12)) / BigInt(10);
          } catch {
            txReq.gasLimit = BigInt(100000);
          }
        } else if (txReq.gas && !txReq.gasLimit) {
          txReq.gasLimit = BigInt(txReq.gas);
          delete txReq.gas;
        }
      }

      const response = await this._wallet.sendTransaction(txReq);
      return response.hash;
    } catch (e) {
      logService.warn('sendDappsTransaction failed', e?.reason || e?.message);
      throw new WalletError('TX_SEND_FAILED', e?.reason || e?.message);
    }
  }

  async #ensureWallet() {
    if (this._wallet) return;
    const pk = await this.deps.getPrivateKey(this._index);
    if (typeof pk !== 'string' || !pk.startsWith('0x') || pk.length !== 66) {
      throw new WalletError('INTERNAL', 'EVM private key must be 0x-prefixed 32-byte hex');
    }
    this._wallet = new Wallet(pk, this.provider);
  }

  async #addressAt(index) {
    const pk = await this.deps.getPrivateKey(index);
    return new Wallet(pk).address;
  }

  async listAccounts() {
    const address = await this.#addressAt(this._index);
    return [{ index: this._index, address }];
  }

  async useAccount(index) {
    this._index = index;
    this._wallet = null;
    await this.#ensureWallet();
  }

  async activeAccount() {
    const address = await this.#addressAt(this._index);
    return { index: this._index, address };
  }

  /* -------------------------------- Balances ------------------------------- */

  async getNativeBalance() {
    await this.#ensureWallet();
    const wei = await this.provider.getBalance(this._wallet.address);
    return {
      total: formatEther(wei),
      decimals: this.deps.decimals ?? 18,
      symbol: this.deps.symbol,
    };
  }

  async getTokenBalance(tokenAddress) {
    await this.#ensureWallet();
    const meta = await this.#resolveTokenMeta(tokenAddress, { allowLazy: true });
    const c = new ethers.Contract(meta.address, ERC20_IFACE.fragments, this.provider);
    const raw = await c.balanceOf(this._wallet.address);
    return { total: formatUnits(raw, meta.decimals), decimals: meta.decimals, symbol: meta.symbol };
  }

  /* --------------------------------- Guards -------------------------------- */

  #ensureCapabilities(intent) {
    if (!['nativeTransfer', 'tokenTransfer', 'contractCall'].includes(intent.kind)) {
      throw new WalletError('NOT_SUPPORTED', `Unsupported intent: ${intent.kind}`);
    }
  }

  #computePlatformFeeRawBN(intent, amountRawBN, sendDecimals) {
    const pf = intent.platformFee || null;
    if (!pf?.receiver) return ZERO;

    let fee = ZERO;
    if (pf.percent != null && amountRawBN > ZERO) {
      fee += percentOf(amountRawBN, pf.percent);
    }
    if (pf.fixed != null) {
      fee += unitToWei(pf.fixed, sendDecimals);
    }
    return fee;
  }

  async #populateUnsignedTx(base, kindHint = 'nativeTransfer') {
    const net = await this.provider.getNetwork();
    const chainIdNum = this.deps.chainIdNumber ?? Number(net.chainId);

    const MIN_NATIVE_GAS = BigInt(21_000);
    const TOKEN_BASELINE = BigInt(65_000);
    const CALL_BASELINE = BigInt(100_000);

    let gasLimit;
    try {
      const est = await this.provider.estimateGas({ ...base, from: this._wallet.address });
      const estBN = BigInt(est);
      gasLimit = kindHint === 'nativeTransfer'
        ? (estBN < MIN_NATIVE_GAS ? MIN_NATIVE_GAS : estBN)
        : (estBN * BigInt(12)) / BigInt(10);
    } catch {
      gasLimit =
        kindHint === 'nativeTransfer' ? MIN_NATIVE_GAS :
          kindHint === 'tokenTransfer' ? TOKEN_BASELINE :
            CALL_BASELINE;
    }

    const fd = await this.provider.getFeeData();
    let useEip1559 = false;
    try {
      const latestBlock = await this.provider.getBlock('latest');
      const baseFee = latestBlock?.baseFeePerGas;
      useEip1559 = baseFee != null && BigInt(baseFee) > BigInt(0);
    } catch {
      useEip1559 = false;
    }

    const gasPrice = fd.gasPrice ?? ONE_GWEI * BigInt(1);
    let txParams;
    if (useEip1559 && fd.maxFeePerGas != null) {
      let maxPriorityFeePerGas = fd.maxPriorityFeePerGas ?? ONE_GWEI * BigInt(2);
      let maxFeePerGas = fd.maxFeePerGas ?? (gasPrice * BigInt(12)) / BigInt(10);
      if (maxPriorityFeePerGas > maxFeePerGas) {
        maxPriorityFeePerGas = maxFeePerGas / BigInt(2);
        if (maxFeePerGas < gasPrice) {
          maxFeePerGas = (gasPrice * BigInt(12)) / BigInt(10);
          maxPriorityFeePerGas = maxFeePerGas / BigInt(2);
        }
      }
      txParams = { ...base, chainId: chainIdNum, type: 2, gasLimit, maxFeePerGas, maxPriorityFeePerGas };
    } else {
      txParams = { ...base, chainId: chainIdNum, type: 0, gasLimit, gasPrice };
    }

    const populated = await this._wallet.populateTransaction(txParams);
    const { from: _omit, ...unsigned } = populated;
    return unsigned;
  }

  #maybeApplyPlatformFee(intent, sendDecimals) {
    const pf = intent?.platformFee;
    const subtract = pf?.mode === 'subtract' || intent?.applyPlatformFeeByReducingAmount === true;
    if (!subtract || !pf?.receiver) return intent;

    const amountBase =
      intent.kind === 'nativeTransfer'
        ? parseEther(String(intent.amount ?? 0))
        : parseUnits(String(intent.amount ?? 0), sendDecimals);

    let feeBase = ZERO;
    if (pf.percent != null) feeBase += percentOf(amountBase, pf.percent);
    if (pf.fixed != null) feeBase += parseUnits(String(pf.fixed), sendDecimals);
    if (feeBase <= ZERO) return intent;

    const net = amountBase > feeBase ? amountBase - feeBase : ZERO;
    const newAmount =
      intent.kind === 'nativeTransfer'
        ? Number(formatEther(net))
        : Number(formatUnits(net, sendDecimals));

    return { ...intent, amount: newAmount };
  }

  /* ----------------------- estimate / build / sign / send ------------------- */

  async estimate(intent) {
    await this.#ensureWallet();
    this.#ensureCapabilities(intent);

    const nativeSymbol = this.deps.symbol;
    const nativeDecimals = this.deps.decimals ?? 18;
    let sendSymbol = nativeSymbol;
    let sendDecimals = nativeDecimals;

    if (intent.kind === 'tokenTransfer') {
      const meta = await this.#resolveTokenMeta(intent.tokenAddress, { allowLazy: true });
      sendDecimals = meta.decimals;
      sendSymbol = meta.symbol;
    }

    const amountRawBN =
      intent.kind === 'nativeTransfer' ? etherToWei(intent.amount ?? 0) :
        intent.kind === 'tokenTransfer' ? unitToWei(intent.amount ?? 0, sendDecimals) :
          intent.kind === 'contractCall' ? BigInt(intent.value ?? 0) : ZERO;

    const txReq = await this.#toTxReq(intent, sendDecimals);

    let gasLimitBN;
    try {
      gasLimitBN = BigInt(await this.provider.estimateGas({ ...txReq, from: this._wallet.address }));
    } catch (err) {
      if (intent.kind === 'nativeTransfer') gasLimitBN = BigInt(21_000);
      else if (intent.kind === 'tokenTransfer') gasLimitBN = BigInt(65_000);
      else throw new WalletError('GAS_ESTIMATE_FAILED', err?.reason || err?.message || 'estimateGas failed');
    }

    const fd = await this.provider.getFeeData();
    const is1559 = !!fd.maxFeePerGas || !!fd.maxPriorityFeePerGas;
    const maxFeePerGasBN = BigInt(fd.maxFeePerGas ?? fd.gasPrice ?? ZERO);
    const maxPriorityFeePerGasBN = BigInt(fd.maxPriorityFeePerGas ?? ZERO);
    const feeWeiBN = maxFeePerGasBN * gasLimitBN;
    const networkFeeHuman = weiToEth(feeWeiBN);

    const platformFeeRawBN = this.#computePlatformFeeRawBN(intent, amountRawBN, sendDecimals);
    const willReduceAmount = intent.platformFee?.mode === 'subtract' || intent.applyPlatformFeeByReducingAmount === true;
    const totalAmountSendBN = amountRawBN;
    const actualReceiveBN = willReduceAmount
      ? (amountRawBN > platformFeeRawBN ? amountRawBN - platformFeeRawBN : ZERO)
      : amountRawBN;

    const details = {
      chainId: this.deps.chainId,
      kind: intent.kind,
      networkFeeRaw: feeWeiBN,
      networkFeeHuman,
      decimals: String(nativeDecimals),
      assetSymbol: nativeSymbol,
      gasModel: is1559 ? 'eip1559' : 'legacy',
      gasLimit: gasLimitBN,
      maxFeePerGas: maxFeePerGasBN,
      maxPriorityFeePerGas: maxPriorityFeePerGasBN,
      baseFeePerGas: fd.lastBaseFeePerGas ?? null,
      suggestedGasPrice: fd.gasPrice ?? null,
      token: intent.kind === 'tokenTransfer'
        ? { address: String(intent.tokenAddress), symbol: sendSymbol, decimals: String(sendDecimals) }
        : null,
      platformFeeRaw: platformFeeRawBN,
      platformFeeHuman: weiToUnit(platformFeeRawBN, sendDecimals),
      willReduceAmount,
      totalAmountSend: weiToUnit(totalAmountSendBN, sendDecimals),
      actualReceive: weiToUnit(actualReceiveBN, sendDecimals),
    };

    return {
      chain: this.deps.chainId,
      currency: sendSymbol,
      amount: weiToUnit(amountRawBN, sendDecimals),
      fee: networkFeeHuman,
      feeUnit: nativeSymbol,
      details,
    };
  }

  async build(intent) {
    await this.#ensureWallet();
    this.#ensureCapabilities(intent);

    const nativeDecimals = this.deps.decimals ?? 18;
    let sendDecimals = nativeDecimals;
    if (intent.kind === 'tokenTransfer') {
      const meta = await this.#resolveTokenMeta(intent.tokenAddress, { allowLazy: true });
      sendDecimals = meta.decimals;
    }

    const adjusted = this.#maybeApplyPlatformFee(intent, sendDecimals);
    const amountRaw =
      adjusted.kind === 'nativeTransfer'
        ? etherToWei(adjusted.amount ?? 0)
        : adjusted.kind === 'tokenTransfer'
          ? unitToWei(adjusted.amount ?? 0, sendDecimals)
          : (adjusted.value != null ? BigInt(adjusted.value) : ZERO);

    const baseMain = await this.#toTxReq(adjusted, sendDecimals);
    const kindHint =
      adjusted.kind === 'tokenTransfer' ? 'tokenTransfer' :
        adjusted.kind === 'contractCall' ? 'contractCall' : 'nativeTransfer';

    const mainUnsigned = await this.#populateUnsignedTx(baseMain, kindHint);

    const pf = adjusted.platformFee;
    const willSubtract = pf?.mode === 'subtract' || adjusted.applyPlatformFeeByReducingAmount === true;
    const feeRaw = this.#computePlatformFeeRawBN(adjusted, amountRaw, sendDecimals);
    const needSeparateFeeTx = pf?.receiver && feeRaw > ZERO && !willSubtract;

    if (!needSeparateFeeTx) return mainUnsigned;

    const feeTo = pf.receiver;
    const isToken = adjusted.kind === 'tokenTransfer';
    const feeReq = isToken
      ? { to: String(adjusted.token), data: ERC20_IFACE.encodeFunctionData('transfer', [feeTo, feeRaw]), value: ZERO }
      : { to: feeTo, value: feeRaw };

    let feeUnsigned = await this.#populateUnsignedTx(feeReq, isToken ? 'tokenTransfer' : 'nativeTransfer');
    if (mainUnsigned.nonce != null) {
      feeUnsigned = { ...feeUnsigned, nonce: Number(mainUnsigned.nonce) + 1 };
    }
    return [mainUnsigned, feeUnsigned];
  }

  async submit(intent) {
    await this.#ensureWallet();
    this.#ensureCapabilities(intent);

    const nativeDecimals = this.deps.decimals ?? 18;
    let sendDecimals = nativeDecimals;
    if (intent.kind === 'tokenTransfer') {
      const meta = await this.#resolveTokenMeta(intent.tokenAddress, { allowLazy: true });
      sendDecimals = meta.decimals;
    }

    const adjusted = this.#maybeApplyPlatformFee(intent, sendDecimals);
    const txReq = await this.#toTxReq(adjusted, sendDecimals);

    const MIN_NATIVE_GAS = BigInt(21_000);
    const TOKEN_BASELINE = BigInt(65_000);
    const kindHint = adjusted.kind === 'tokenTransfer' ? 'tokenTransfer'
      : adjusted.kind === 'contractCall' ? 'contractCall' : 'nativeTransfer';

    let gasLimit;
    try {
      const est = await this.provider.estimateGas({ ...txReq, from: this._wallet.address });
      const estBN = BigInt(est);
      gasLimit = kindHint === 'nativeTransfer'
        ? (estBN < MIN_NATIVE_GAS ? MIN_NATIVE_GAS : estBN)
        : (estBN * BigInt(12)) / BigInt(10);
    } catch {
      gasLimit = kindHint === 'nativeTransfer' ? MIN_NATIVE_GAS
        : kindHint === 'tokenTransfer' ? TOKEN_BASELINE : BigInt(100_000);
    }

    let useEip1559 = false;
    try {
      const latestBlock = await this.provider.getBlock('latest');
      const baseFee = latestBlock?.baseFeePerGas;
      useEip1559 = baseFee != null && BigInt(baseFee) > BigInt(0);
    } catch {
      useEip1559 = false;
    }

    const fd = await this.provider.getFeeData();
    const gasPrice = fd.gasPrice ?? ONE_GWEI * BigInt(1);

    let feeParams;
    if (useEip1559 && fd.maxFeePerGas != null) {
      let maxPriorityFeePerGas = fd.maxPriorityFeePerGas ?? ONE_GWEI * BigInt(2);
      let maxFeePerGas = fd.maxFeePerGas ?? (gasPrice * BigInt(12)) / BigInt(10);
      if (maxPriorityFeePerGas > maxFeePerGas) {
        maxPriorityFeePerGas = maxFeePerGas / BigInt(2);
        if (maxFeePerGas < gasPrice) {
          maxFeePerGas = (gasPrice * BigInt(12)) / BigInt(10);
          maxPriorityFeePerGas = maxFeePerGas / BigInt(2);
        }
      }
      feeParams = { type: 2, maxFeePerGas, maxPriorityFeePerGas };
    } else {
      feeParams = { type: 0, gasPrice };
    }

    // Do NOT silently auto-broadcast replacement self-transfers without user consent.
    const txNonce = await this.provider.getTransactionCount(this._wallet.address, 'pending');

    const finalTx = {
      to: txReq.to,
      data: txReq.data || undefined,
      value: txReq.value != null ? BigInt(txReq.value) : BigInt(0),
      nonce: txNonce,
      gasLimit,
      ...feeParams,
    };

    const response = await this._wallet.sendTransaction(finalTx);
    return { txid: response.hash };
  }

  async sign(unsignedTxOrArray) {
    await this.#ensureWallet();
    const net = await this.provider.getNetwork();
    const chainIdNum = this.deps.chainIdNumber ?? Number(net.chainId);

    const normalizeForTxFrom = (u) => {
      const txLike = (u && typeof u === 'object' && !('length' in u)) ? u : Transaction.from(u);
      const { from: _ignoreFrom, ...noFrom } = txLike;
      const t = { ...noFrom };
      if (t.gasLimit != null) t.gasLimit = BigInt(t.gasLimit);
      if (t.maxFeePerGas != null) t.maxFeePerGas = BigInt(t.maxFeePerGas);
      if (t.maxPriorityFeePerGas != null) t.maxPriorityFeePerGas = BigInt(t.maxPriorityFeePerGas);
      if (t.gasPrice != null) t.gasPrice = BigInt(t.gasPrice);
      if (t.value != null) t.value = BigInt(t.value);
      if (t.type != null) t.type = Number(t.type);
      if (t.chainId != null) t.chainId = Number(t.chainId);
      if (t.nonce != null) t.nonce = Number(t.nonce);
      if (!t.chainId || t.chainId === 0) t.chainId = chainIdNum;
      return t;
    };

    const signOne = async (u) => {
      const unsigned = Transaction.from(normalizeForTxFrom(u));
      const raw = await this._wallet.signTransaction(unsigned);
      return { kind: 'tx', raw };
    };

    if (Array.isArray(unsignedTxOrArray)) {
      const out = [];
      for (const u of unsignedTxOrArray) out.push(await signOne(u));
      return out;
    }
    return await signOne(unsignedTxOrArray);
  }

  async send(signedOrArray) {
    const sendOne = async (signed) => {
      if (!signed || signed.kind !== 'tx') {
        throw new WalletError('NOT_SUPPORTED', 'send expects { kind:"tx", raw }');
      }
      const raw = signed.raw;
      if (this.provider?.broadcastTransaction) {
        const resp = await this.provider.broadcastTransaction(raw);
        return resp.hash ?? resp;
      }
      if (this.provider?.send) return await this.provider.send('eth_sendRawTransaction', [raw]);
      if (this._wallet?.provider?.send) return await this._wallet.provider.send('eth_sendRawTransaction', [raw]);
      throw new WalletError('INTERNAL', 'No way to broadcast transaction on current provider');
    };

    if (Array.isArray(signedOrArray)) {
      const hashes = [];
      for (const s of signedOrArray) hashes.push(await sendOne(s));
      return hashes;
    }
    return await sendOne(signedOrArray);
  }

  async signMessage(message) {
    if (this.deps.token) {
      throw new WalletError('NOT_SUPPORTED', 'Token wallet does not support message signing');
    }
    await this.#ensureWallet();
    const sig = await this._wallet.signMessage(message);
    return { kind: 'message', signature: sig };
  }

  on() { return () => {}; }

  /* --------------------------- tx request builder --------------------------- */

  async #toTxReq(intent, tokenDecimalsIfAny = 18) {
    if (intent.kind === 'nativeTransfer') {
      return { to: intent.to, value: etherToWei(intent.amount) };
    }
    if (intent.kind === 'tokenTransfer') {
      if (!intent.tokenAddress) throw new WalletError('INVALID_INTENT', 'tokenTransfer requires intent.tokenAddress');
      const amt = unitToWei(intent.amount, tokenDecimalsIfAny ?? 18);
      const data = ERC20_IFACE.encodeFunctionData('transfer', [intent.to, amt]);
      return { to: String(intent.tokenAddress), data, value: ZERO };
    }
    if (intent.kind === 'contractCall') {
      return {
        to: intent.to,
        data: intent.data,
        value: intent.value ? BigInt(intent.value) : ZERO,
      };
    }
    throw new WalletError('NOT_SUPPORTED', `Unsupported EVM intent: ${intent.kind}`);
  }

  async getTransactionHistory({ address = null, tokenAddress = null, chain = this.deps.chainId, limit = 20 } = {}) {
    await this.#ensureWallet();
    const targetAddr = address || this._wallet.address;
    const client = this.deps.txHistoryProvider;
    if (!client) throw new WalletError('MISSING_CLIENT', 'Moralis client not configured');
    if (!targetAddr || !targetAddr.startsWith('0x')) throw new WalletError('INVALID_ADDRESS', 'Invalid wallet address');

    try {
      let endpoint = '';
      let params = { chain, limit, order: 'DESC' };
      if (tokenAddress && tokenAddress.startsWith('0x')) {
        endpoint = `/${targetAddr}/erc20/transfers`;
        params.contract_addresses = tokenAddress;
      } else {
        endpoint = `/wallets/${targetAddr}/history`;
      }

      const { data } = await client.get(endpoint, { params });
      const list = data.result || data;

      return list.map((tx) => {
        const isToken = !!tx.address || !!tx.token_symbol || !!tx.contract_type;
        const symbol = isToken ? tx.token_symbol || 'TOKEN' : this.deps.symbol || 'ETH';
        const valueRaw = tx.value || tx.value_decimal || tx.value_formatted || '0';
        const valueHuman = isToken
          ? formatUnits(valueRaw, parseInt(tx.token_decimals, 10) || 18)
          : formatEther(valueRaw);

        return {
          hash: tx.transaction_hash || tx.hash,
          from: tx.from_address,
          to: tx.to_address,
          valueRaw,
          value: valueHuman,
          symbol,
          category: isToken ? 'token' : 'native',
          blockNumber: tx.block_number,
          timestamp: tx.block_timestamp,
          direction: targetAddr.toLowerCase() === (tx.to_address || '').toLowerCase() ? 'in' : 'out',
          explorerUrl: this.deps?.explorerBaseUrl
            ? `${this.deps.explorerBaseUrl.replace(/\/+$/, '')}/${tx.transaction_hash || tx.hash}`
            : null,
        };
      });
    } catch (e) {
      logService.error('getTransactionHistory failed', e?.message || e);
      throw new WalletError('MORALIS_FETCH_FAILED', e?.message || 'Failed to fetch transaction history');
    }
  }
}