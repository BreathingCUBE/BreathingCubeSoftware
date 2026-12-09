/**
 * Sending an invite link: the phone's share sheet, or in a browser its share
 * sheet if it has one (phones), otherwise the clipboard (desktop).
 */

import { Platform, Share } from 'react-native';

export type ShareResult = 'shared' | 'copied' | 'failed';

export async function shareLink(url: string, message: string): Promise<ShareResult> {
  if (Platform.OS !== 'web') {
    try {
      await Share.share({ message: `${message} ${url}`, url });
      return 'shared';
    } catch {
      return 'failed';
    }
  }
  const nav = globalThis.navigator as Navigator | undefined;
  if (nav?.share) {
    try {
      await nav.share({ text: message, url });
      return 'shared';
    } catch (e) {
      if ((e as Error).name === 'AbortError') return 'failed'; // Closed the sheet.
    }
  }
  try {
    await nav?.clipboard?.writeText(url);
    return 'copied';
  } catch {
    return 'failed';
  }
}
