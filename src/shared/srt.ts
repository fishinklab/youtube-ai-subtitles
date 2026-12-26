import { splitLongCues } from './cue-splitter';
import type { SubtitleMode, TranslatedCue } from './types';

export function formatSrtTimestamp(timeMs: number): string {
  const ms = Math.max(0, Math.trunc(timeMs));
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  const twoDigits = (value: number) => String(value).padStart(2, '0');
  return `${twoDigits(hours)}:${twoDigits(minutes)}:${twoDigits(seconds)},${String(ms % 1000).padStart(3, '0')}`;
}

export function cuesToSrt(
  cues: readonly TranslatedCue[],
  mode: Exclude<SubtitleMode, 'native'>,
  { chineseFirst = true, bom = false }: { chineseFirst?: boolean; bom?: boolean } = {},
): string {
  const blocks: string[] = [];
  for (const cue of splitLongCues(cues)) {
    const { en, zh } = cue;
    const tracks = mode === 'chinese' ? [zh.trim() || en]
      : mode === 'english' ? [en]
      : chineseFirst ? [zh, en] : [en, zh];
    const subtitle = tracks.flatMap((track) => track.split(/\r\n?|\n/u))
      .map((line) => line.trim()).filter(Boolean).join('\n');
    if (!subtitle) continue;
    blocks.push([
      String(blocks.length + 1),
      `${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(cue.endMs)}`,
      subtitle,
    ].join('\n'));
  }
  return (bom ? '\uFEFF' : '') + (blocks.length ? blocks.join('\n\n') + '\n\n' : '');
}
