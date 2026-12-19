// src/components/TokenIcon.js
import React from 'react';
import { View } from 'react-native';
import { useSnapshot } from 'valtio';
import { tokenIconStore } from '@features/tokens/icon/state/tokenIconStore';
import VText from '@src/shared/ui/primitives/VText';
import VImage from '@src/shared/ui/primitives/VImage';

export default function TokenIcon({ tokenKey, symbol, className = 'w-12 h-12 rounded-full' }) {
  const snap = useSnapshot(tokenIconStore);

  // Try exact key first, then progressively looser keys.
  // tokenKey is usually "<chainId>:<symbol>:<address>". Fall back to "<chainId>:<symbol>".
  let iconSource = tokenKey ? snap.icons[String(tokenKey).toLowerCase()] : null;
  if (!iconSource && tokenKey) {
    const parts = String(tokenKey).toLowerCase().split(':');
    if (parts.length >= 2) {
      const chainSym = `${parts[0]}:${parts[1]}`;
      iconSource = snap.icons[chainSym];
    }
  }
  if (!iconSource) iconSource = snap.icons.fallback;

  // Some logos (e.g. landscape images with whitespace) look too small with
  // "contain". Use "cover" for those so they fill the circle / zoom in.
  const COVER_SYMBOLS = ['RWAT'];
  const resize = COVER_SYMBOLS.includes(String(symbol || '').toUpperCase()) ? 'cover' : 'contain';

  if (iconSource?.uri || typeof iconSource === 'number') {
    return (
      <VImage
        source={iconSource}
        className={className}
        resizeMode={resize}
      />
    );
  }
  // fallback to initials
  return (
    <View
      className="rounded-full bg-item items-center justify-center w-12 h-12"
    >
      <VText className="text-title font-semibold">
        {(symbol || '?').slice(0, 3).toUpperCase()}
      </VText>
    </View>
  );
}
