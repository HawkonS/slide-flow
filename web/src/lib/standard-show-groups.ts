/** 标准放映分类展示：按配置的一级分类，把放映拆分到各二级标签分组下。 */

export const UNCLASSIFIED_SHOW_GROUP = "未分类";
export const UNCATEGORIZED_TAG_CATEGORY = "未分类";

/** 与后端 split_tag_name 保持一致：标签格式为「一级分类-二级标签」。 */
export function splitClassificationTag(rawName: string): {
  category: string;
  label: string;
} {
  const name = rawName.trim();
  const separator = name.indexOf("-");
  if (separator > 0) {
    const category = name.slice(0, separator).trim();
    const label = name.slice(separator + 1).trim();
    if (category && label) return { category, label };
  }
  return { category: UNCATEGORIZED_TAG_CATEGORY, label: name };
}

export interface StandardShowGroup<T> {
  name: string;
  shows: T[];
}

export interface StandardShowOrderGroup {
  label: string;
  show_ids: number[];
}

export interface StandardShowOrderState {
  category: string;
  groups: StandardShowOrderGroup[];
}

/**
 * 按指定一级分类下的二级标签分组。
 * - 同一放映命中多个二级标签时，会同时出现在这些分组中；
 * - 没有命中该一级分类的放映归入「未分类」，不会被隐藏；
 * - 传入与当前一级分类匹配的自定义顺序时，标签分组顺序和分组内放映顺序以保存的顺序为准；
 * - 其余情况分组按名称排序，「未分类」固定排在最后。
 */
export function groupStandardShowsBySecondaryCategory<
  T extends { id: number; tags?: string | null },
>(shows: T[], category: string, order?: StandardShowOrderState | null): StandardShowGroup<T>[] {
  const target = category.trim();
  if (!target) return [];
  const groups = new Map<string, T[]>();
  for (const show of shows) {
    const labels = new Set<string>();
    for (const rawTag of (show.tags || "").split(/[，,\s]+/)) {
      const tag = rawTag.trim();
      if (!tag) continue;
      const parsed = splitClassificationTag(tag);
      if (parsed.category === target) labels.add(parsed.label);
    }
    const memberships = labels.size > 0 ? Array.from(labels) : [UNCLASSIFIED_SHOW_GROUP];
    for (const label of memberships) {
      const bucket = groups.get(label);
      if (bucket) bucket.push(show);
      else groups.set(label, [show]);
    }
  }
  const useOrder = Boolean(order && order.category === target);
  const groupRank = new Map<string, number>();
  const showRankByLabel = new Map<string, Map<number, number>>();
  if (useOrder && order) {
    order.groups.forEach((group, index) => {
      if (!groupRank.has(group.label)) groupRank.set(group.label, index);
      if (!showRankByLabel.has(group.label)) {
        showRankByLabel.set(
          group.label,
          new Map(group.show_ids.map((showId, showIndex) => [showId, showIndex])),
        );
      }
    });
  }
  return Array.from(groups.entries())
    .map(([name, items]) => {
      const showRank = showRankByLabel.get(name);
      if (!showRank) return { name, shows: items };
      const ordered = items
        .map((item, index) => ({ item, index, rank: showRank.get(item.id) }))
        .sort((a, b) => {
          if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
          if (a.rank !== undefined) return -1;
          if (b.rank !== undefined) return 1;
          return a.index - b.index;
        })
        .map(({ item }) => item);
      return { name, shows: ordered };
    })
    .sort((a, b) => {
      const aRank = groupRank.get(a.name);
      const bRank = groupRank.get(b.name);
      if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
      if (aRank !== undefined) return -1;
      if (bRank !== undefined) return 1;
      if (a.name === UNCLASSIFIED_SHOW_GROUP) return 1;
      if (b.name === UNCLASSIFIED_SHOW_GROUP) return -1;
      return a.name.localeCompare(b.name, "zh-Hans-CN");
    });
}
