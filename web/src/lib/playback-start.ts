import type { ShowResource } from "./types";

const PLAYBACK_PAGE_PARAM = "page";

/**
 * 播放地址里的起始页参数（1 起）。
 * 未提供或格式非法时返回 null，播放器从头开始。
 */
export function readPlaybackStartIndex(search: string): number {
  const raw = new URLSearchParams(search).get(PLAYBACK_PAGE_PARAM);
  if (raw === null || !/^[1-9]\d*$/.test(raw)) return 0;
  const page = Number(raw);
  return Number.isSafeInteger(page) ? page - 1 : 0;
}

/**
 * 把详情页当前预览的页面换算成播放器里的 1 起页码。
 *
 * 全屏放映会过滤掉不可访问的页面，页码按可访问页面序列计数；
 * 讲演放映保留原始顺序，页码按放映页面顺序计数。
 * 当前页不可访问时，优先选择它之后最近的可访问页面，其次之前最近的一页。
 */
export function playbackPageForPreview(
  resources: ShowResource[],
  activeIndex: number,
  accessibleOnly: boolean,
): number | null {
  if (!resources.length) return null;
  const index = Math.max(0, Math.min(activeIndex, resources.length - 1));
  let target = resources[index]?.accessible ? index : -1;
  if (target < 0) {
    for (let i = index + 1; i < resources.length; i++) {
      if (resources[i]?.accessible) {
        target = i;
        break;
      }
    }
  }
  if (target < 0) {
    for (let i = index - 1; i >= 0; i--) {
      if (resources[i]?.accessible) {
        target = i;
        break;
      }
    }
  }
  if (target < 0) return null;
  if (!accessibleOnly) return target + 1;
  let accessibleIndex = 1;
  for (let i = 0; i < target; i++) {
    if (resources[i]?.accessible) accessibleIndex++;
  }
  return accessibleIndex;
}
