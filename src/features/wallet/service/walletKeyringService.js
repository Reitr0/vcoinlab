import log from '@src/shared/infra/log/logService';
import db from '@src/shared/infra/db/db';

import { bip39Service } from '@src/shared/lib/crypto/bip39';
import { HDNodeWallet } from 'ethers';

import * as btc from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import BIP32Factory from 'bip32';

import { derivePath as deriveEd25519Path } from 'ed25519-hd-key';
import * as ed25519 from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha2';

import { TronWeb } from 'tronweb';
import { Keypair } from '@solana/web3.js';

btc.initEccLib(ecc);
const bip32 = BIP32Factory(ecc);
ed25519.hashes = ed25519.hashes || {};
ed25519.hashes.sha512 = sha512;

const PATHS = {
  ethereum: "m/44'/60'/0'/0/0",
  bsc: "m/44'/60'/0'/0/0",
  polygon: "m/44'/60'/0'/0/0",
  slx: "m/44'/60'/0'/0/0",
  tron: "m/44'/195'/0'/0/0",
  solana: "m/44'/501'/0'/0'",
  bitcoin: "m/84'/0'/0'/0/0",
};

const chainToLabel = {
  ethereum: 'ERC20',
  bsc: 'BEP20',
  slx: 'SLX Network',
  tron: 'Tron',
  solana: 'solana',
  bitcoin: 'Bitcoin',
};

export const DEFAULT_KEYRING = {
  v: 1,
  mnemonic: '',
  meta: {
    createdAt: Date.now(),
    lastUnlockAt: 0,
    backedUp: false,
    wordCount: 0,
    locale: 'en',
  },
};

const keyringDoc = db.doc('keyring.v1', { defaults: DEFAULT_KEYRING });

export const walletKeyringService = {
  get() {
    try {
      return keyringDoc.get() || { ...DEFAULT_KEYRING };
    } catch (e) {
      log.warn('walletKeyringService.get failed', { message: e?.message });
      return { ...DEFAULT_KEYRING };
    }
  },

  update(patch = {}) {
    try {
      const saved = keyringDoc.patch((cur) => ({ ...cur, ...patch }));
      log.debug('walletKeyringService.update ok', { keys: Object.keys(patch) });
      return saved;
    } catch (e) {
      log.warn('walletKeyringService.update failed', { message: e?.message });
      return this.get();
    }
  },

  reset() {
    try {
      return keyringDoc.reset();
    } catch (e) {
      log.warn('walletKeyringService.reset failed', { message: e?.message });
      return { ...DEFAULT_KEYRING };
    }
  },

  saveMnemonic(mnemonic, { wordCount = 12, locale = 'en' } = {}) {
    try {
      const rec = this.get();
      const normalizedMnemonic = this.normalizeMnemonic(mnemonic);
      const saved = keyringDoc.set({
        ...DEFAULT_KEYRING,
        mnemonic: normalizedMnemonic,
        meta: {
          ...rec.meta,
          createdAt: rec.meta?.createdAt || Date.now(),
          wordCount,
          locale,
          backedUp: false,
          lastUnlockAt: 0,
        },
      });
      log.debug('walletKeyringService.saveMnemonic ok');
      return saved;
    } catch (e) {
      log.warn('walletKeyringService.saveMnemonic failed', { message: e?.message });
      return this.get();
    }
  },

  ensureMnemonic(mnemonic, { wordCount = 12, locale = 'en' } = {}) {
    try {
      const rec = this.get();
      if (rec?.mnemonic && rec.mnemonic.trim().length > 0) {
        return this.normalizeMnemonic(rec.mnemonic);
      }
      const normalizedMnemonic = this.normalizeMnemonic(mnemonic);
      const saved = keyringDoc.set({
        ...DEFAULT_KEYRING,
        mnemonic: normalizedMnemonic,
        meta: {
          ...rec.meta,
          createdAt: rec.meta?.createdAt || Date.now(),
          wordCount,
          locale,
          backedUp: false,
          lastUnlockAt: 0,
        },
      });
      return saved.mnemonic;
    } catch (e) {
      log.warn('walletKeyringService.ensureMnemonic failed', { message: e?.message });
      return this.normalizeMnemonic(mnemonic);
    }
  },

  markBackedUp() {
    try {
      return keyringDoc.patch((cur) => ({
        ...cur,
        meta: { ...cur.meta, backedUp: true },
      }));
    } catch (e) {
      log.warn('walletKeyringService.markBackedUp failed', { message: e?.message });
      return this.get();
    }
  },

  normalizeMnemonic(mnemonic) {
    if (!mnemonic) return '';
    return mnemonic
      .toLowerCase()
      .replace(/\u3000/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  },

  async deriveAllChains(mnemonic, { wordCount = 12, locale = 'en' } = {}) {
    try {
      const rec = this.get();
      let useMnemonic = rec?.mnemonic?.trim();

      if (!useMnemonic && mnemonic && mnemonic.trim().length > 0) {
        const normalizedMnemonic = this.normalizeMnemonic(mnemonic);
        const saved = keyringDoc.set({
          ...DEFAULT_KEYRING,
          mnemonic: normalizedMnemonic,
          meta: {
            ...rec.meta,
            createdAt: rec.meta?.createdAt || Date.now(),
            wordCount,
            locale,
            backedUp: false,
            lastUnlockAt: 0,
          },
        });
        useMnemonic = saved.mnemonic;
      } else if (useMnemonic) {
        useMnemonic = this.normalizeMnemonic(useMnemonic);
      }

      if (!useMnemonic) throw new Error('No mnemonic available to derive from');

      const out = {};
      const seedBuf = bip39Service.mnemonicToSeed(useMnemonic, '');
      const seed = seedBuf instanceof Uint8Array ? seedBuf : new Uint8Array(Buffer.from(seedBuf));

      const hdNode = HDNodeWallet.fromSeed(seed);
      for (const chain of ['ethereum', 'bsc', 'slx']) {
        const path = PATHS[chain];
        const child = hdNode.derivePath(path);
        out[chain] = { address: child.address, privateKey: child.privateKey, path, tag: chainToLabel[chain] };
      }

      {
        const path = PATHS.tron;
        const child = hdNode.derivePath(path);
        out.tron = {
          address: TronWeb.address.fromHex(child.address),
          privateKey: child.privateKey,
          path,
          tag: chainToLabel.tron,
        };
      }

      {
        const path = PATHS.bitcoin;
        const root = bip32.fromSeed(
          seedBuf instanceof Uint8Array ? Buffer.from(seedBuf) : seedBuf,
          btc.networks.bitcoin
        );
        const child = root.derivePath(path);
        const { address } = btc.payments.p2wpkh({
          pubkey: Buffer.from(child.publicKey),
          network: btc.networks.bitcoin,
        });
        out.bitcoin = { address, privateKey: child.privateKey, path, tag: chainToLabel.bitcoin };
      }

      {
        const path = PATHS.solana;
        const seedHex = Buffer.isBuffer(seed) ? seed.toString('hex') : Buffer.from(seed).toString('hex');
        const { key } = deriveEd25519Path(path, seedHex);
        const solAddr = Keypair.fromSeed(key).publicKey.toBase58();
        out.solana = { address: solAddr, privateKey: key, path, tag: chainToLabel.solana };
      }

      try {
        this.update({ meta: { ...rec.meta, lastUnlockAt: Date.now() } });
      } catch {}

      return { mnemonic: useMnemonic, out };
    } catch (e) {
      log.warn('walletKeyringService.deriveAllChains failed', { message: e?.message });
      throw e;
    }
  },

  async deriveFromMnemonic(mnemonic) {
    try {
      const useMnemonic = this.normalizeMnemonic(mnemonic);
      if (!useMnemonic) throw new Error('Empty mnemonic');

      const out = {};
      const seedBuf = bip39Service.mnemonicToSeed(useMnemonic, '');
      const seed = seedBuf instanceof Uint8Array ? seedBuf : new Uint8Array(Buffer.from(seedBuf));

      const hdNode = HDNodeWallet.fromSeed(seed);
      for (const chain of ['ethereum', 'bsc', 'slx']) {
        const path = PATHS[chain];
        const child = hdNode.derivePath(path);
        out[chain] = { address: child.address, privateKey: child.privateKey, path, tag: chainToLabel[chain] };
      }

      {
        const path = PATHS.tron;
        const child = hdNode.derivePath(path);
        out.tron = {
          address: TronWeb.address.fromHex(child.address),
          privateKey: child.privateKey,
          path,
          tag: chainToLabel.tron,
        };
      }

      {
        const path = PATHS.bitcoin;
        const root = bip32.fromSeed(
          seedBuf instanceof Uint8Array ? Buffer.from(seedBuf) : seedBuf,
          btc.networks.bitcoin
        );
        const child = root.derivePath(path);
        const { address } = btc.payments.p2wpkh({
          pubkey: Buffer.from(child.publicKey),
          network: btc.networks.bitcoin,
        });
        out.bitcoin = { address, privateKey: child.privateKey, path, tag: chainToLabel.bitcoin };
      }

      {
        const path = PATHS.solana;
        const seedHex = Buffer.isBuffer(seed) ? seed.toString('hex') : Buffer.from(seed).toString('hex');
        const { key } = deriveEd25519Path(path, seedHex);
        const solAddr = Keypair.fromSeed(key).publicKey.toBase58();
        out.solana = { address: solAddr, privateKey: key, path, tag: chainToLabel.solana };
      }

      return { mnemonic: useMnemonic, out };
    } catch (e) {
      log.warn('walletKeyringService.deriveFromMnemonic failed', { message: e?.message });
      throw e;
    }
  },
};