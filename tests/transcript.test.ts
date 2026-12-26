import { afterEach, describe, expect, it, vi } from 'vitest';
import { readPlayerResponse, trackInfo } from '../src/injected/player-response';
import { PANEL_ID, transcriptJson3, transcriptParams } from '../src/injected/transcript';
import { parseJson3 } from '../src/shared/json3-parser';

afterEach(() => vi.unstubAllGlobals());

function track(baseUrl: string) {
  vi.stubGlobal('location', new URL('https://www.youtube.com/watch?v=v1'));
  return readPlayerResponse({
    videoDetails: { videoId: 'v1' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', baseUrl }] } },
  })!.tracks[0];
}

describe('YouTube 同源字幕与转写面板', () => {
  it('签名地址保留编码，桥接不传 URL 或参数', () => {
    const path = '/api/timedtext?v=v1&lang=en&signature=x%20a%2Fb&kind=asr';
    const received = track(path);
    expect(received.json3Url).toBe('https://www.youtube.com' + path + '&fmt=json3');
    expect(trackInfo(received)).not.toHaveProperty('json3Url');
  });

  it.each(['https://example.org/api/timedtext?v=v1', '/watch?v=v1', '/api/timedtext?v=v2'])(
    '拒绝站外、跨视频或错误路径 %s', url => expect(track(url).json3Url).toBeUndefined(),
  );

  it('只取当前视频转写面板的参数，支持数组和循环引用', () => {
    const engagementPanels: unknown[] = [];
    engagementPanels.push(engagementPanels, { commands: [{
      contentSourcePanelIdentifier: { tag: PANEL_ID }, globalConfiguration: { params: 'panel' },
    }] });
    const data = { engagementPanels, currentVideoEndpoint: { watchEndpoint: { videoId: 'v1' } } };
    expect(transcriptParams(data, 'v1')).toBe('panel');
    expect(transcriptParams(data, 'v2')).toBeUndefined();
  });

  it('保留转写分段的毫秒起点，不把章节、其他视频或估算词时序混入', () => {
    const row = (startTimeSeconds: number, simpleText: string, videoId = 'v1') => ({
      macroMarkersPanelItemViewModel: {
        onTap: { innertubeCommand: { watchEndpoint: { videoId, startTimeSeconds } } },
        item: { timelineItemViewModel: { contentItems: [{ transcriptSegmentViewModel: { simpleText } }] } },
      },
    });
    const contents = [row(0.08, 'One two'), {}, row(0.9, 'wrong', 'v2'), row(2.51, 'Three')];
    const data = { content: { engagementPanelSectionListRenderer: { content: { sectionListRenderer: {
      contents: [{ itemSectionRenderer: { contents } }],
    } } } } };
    expect(parseJson3(transcriptJson3(data, 'v1', 4))).toEqual([
      { id: 0, startMs: 80, endMs: 2510, text: 'One two' },
      { id: 1, startMs: 2510, endMs: 4000, text: 'Three' },
    ]);
    expect(transcriptJson3(data, 'v3', 4)).toBeUndefined();
    expect(transcriptJson3({}, 'v1', 4)).toBeUndefined();
  });
});

it('按章节索引读取真实同步表，直接毫秒字段优先，长停顿不摊进说话时间', () => {
  const row = (index: number, startTimeSeconds: number, times = {}) => ({
    macroMarkersPanelItemViewModel: {
      index, onTap: { innertubeCommand: { watchEndpoint: { videoId: 'v', startTimeSeconds } } },
      item: { timelineItemViewModel: { contentItems: [{ transcriptSegmentViewModel: { simpleText: 'One two', ...times } }] } },
    },
  });
  const contents = [{}, row(1, 0), row(2, 8, { startMs: '8123', endMs: '8790' }), row(3, 10)];
  const data = {
    content: { engagementPanelSectionListRenderer: { content: { sectionListRenderer: {
      contents: [{ itemSectionRenderer: { contents } }],
    } } } },
    frameworkUpdates: { entityBatchUpdate: { mutations: [{ payload: { timedMarkersListSyncEntity: {
      timedListData: { sections: [{ timedSyncDataList: [
        { syncItemId: 'timeline_view_sync_item0_1', videoTimeMs: '80', endTimeMs: '8000' },
        { syncItemId: 'timeline_view_sync_item0_2', videoTimeMs: '8100', endTimeMs: '9000' },
      ] }] },
    } } }] } },
  };
  expect(parseJson3(transcriptJson3(data, 'v', 180)).map(a => [a.startMs, a.endMs]))
    .toEqual([[80, 880], [8123, 8790], [10000, 10800]]);
});
