import type { CaptionTrackInfo } from './types';

export function selectPreferredTrack<T extends CaptionTrackInfo>(tracks: readonly T[]): T | undefined {
  const isEnglish = ({ languageCode }: T) => /^en(?:-|$)/i.test(languageCode);
  return tracks.find((track) => isEnglish(track) && track.kind === 'manual')
    ?? tracks.find((track) => isEnglish(track) && track.kind === 'asr')
    ?? tracks.find((track) => track.isDefault)
    ?? tracks[0];
}
