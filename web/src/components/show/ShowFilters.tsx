import * as React from "react";
import type { SceneFilters } from "@/lib/tag-defaults";
import { useSearchInput } from "@/lib/use-search-input";
import { RotateCcw, Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import { MobileFilterSheet } from "@/components/common/MobileFilterSheet";
import {
  DEFAULT_RESOURCE_SUBJECT,
  DEFAULT_SORT_KEY,
  RESOURCE_PERMISSION_OPTIONS,
  type SortKey,
} from "@/lib/constants";
import { useMetadataTagOptions } from "@/components/resource/MetadataTagSelect";
import { cn } from "@/lib/utils";
import {
  FilterGroupChip,
  SortFilterChip,
  SubjectFilterChip,
  TagFilterChip,
  type ChipOption,
  type FilterGroup,
} from "@/components/resource/filter-chips";

export interface ShowFiltersProps {
  filters: SceneFilters;
  subjects: string[];
  tags: string[];
  /** 右侧插槽：如"创建放映"按钮 */
  actions?: React.ReactNode;
  /** 标准放映是精选目录，不显示与用户管理相关的权限筛选。 */
  hidePermission?: boolean;
  /** 标准放映默认按自定义顺序展示。 */
  defaultSort?: SortKey;
  /** 是否为排序选项增加「自定义排序」。 */
  showCustomSort?: boolean;
}

export function ShowFilters({
  filters: s,
  subjects,
  tags,
  actions,
  hidePermission = false,
  defaultSort = DEFAULT_SORT_KEY,
  showCustomSort = false,
}: ShowFiltersProps) {
  const searchInput = useSearchInput(s.query, s.setQuery);
  const { options: statusTags } = useMetadataTagOptions("status");
  const statusOptions = React.useMemo<ChipOption[]>(
    () => [{ value: "all", label: "全部" }, ...statusTags],
    [statusTags],
  );

  const subjectOptions = React.useMemo<ChipOption[]>(() => {
    const set = new Set<string>([DEFAULT_RESOURCE_SUBJECT, ...subjects.filter(Boolean)]);
    const sorted = Array.from(set).sort((a, b) => {
      if (a === DEFAULT_RESOURCE_SUBJECT) return -1;
      if (b === DEFAULT_RESOURCE_SUBJECT) return 1;
      return a.localeCompare(b, "zh-Hans-CN");
    });
    return [{ value: "all", label: "全部" }, ...sorted.map((x) => ({ value: x, label: x }))];
  }, [subjects]);

  const groups = React.useMemo<FilterGroup[]>(() => {
    const result: FilterGroup[] = [{
      key: "status",
      label: "状态",
      options: statusOptions,
      value: s.status,
      onChange: (v) => s.setStatus(v as typeof s.status),
    }];
    if (!hidePermission) result.push({
      key: "permission",
      label: "权限",
      options: RESOURCE_PERMISSION_OPTIONS,
      value: s.permission,
      onChange: (v) => s.setPermission(v as typeof s.permission),
    });
    return result;
  }, [hidePermission, s.status, s.permission, s, statusOptions]);

  const filterDirtyCount = [
    s.status !== "all",
    !hidePermission && s.permission !== "all",
  ].filter(Boolean).length;

  const isDirty =
    s.query.trim() !== "" ||
    filterDirtyCount > 0 ||
    s.subject !== "all" ||
    s.tags.length > 0 ||
    s.sort !== defaultSort;
  const activeCount =
    (s.query.trim() ? 1 : 0) +
    filterDirtyCount +
    (s.subject !== "all" ? 1 : 0) +
    (s.tags.length > 0 ? 1 : 0) +
    (s.sort !== defaultSort ? 1 : 0);

  const filterControls = (
    <>
      {/* 筛选（分组下拉） */}
      <FilterGroupChip
        groups={groups}
        dirtyCount={filterDirtyCount}
        onReset={() => s.clear()}
      />

      {/* 主体（独立 chip，可扩展） */}
      <SubjectFilterChip
        options={subjectOptions}
        value={s.subject}
        onChange={(v) => s.setSubject(v)}
      />

      {/* 标签（独立 chip） */}
      <TagFilterChip
        label="标签"
        emptyText="暂无标签"
        tags={tags}
        selected={s.tags}
        mode={s.tagsMode}
        onToggle={(t) => s.toggleTag(t)}
        onClear={() => s.setTags([])}
        onChangeMode={(v) => s.setTagsMode(v)}
      />

      {/* 排序 */}
      <SortFilterChip
        value={s.sort}
        onChange={(v) => s.setSort(v)}
        baseValue={defaultSort}
        includeCustomSort={showCustomSort}
      />

    </>
  );

  return (
    <>
    <div className="hidden flex-wrap items-center gap-2 sm:flex">
      {/* 搜索 */}
      <div className="relative min-w-0 flex-1 sm:flex-none">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          {...searchInput}
          placeholder="搜索标题、关键词"
          className={cn(
            "h-8 w-full rounded-md border bg-background pl-7 pr-3 text-sm shadow-sm outline-none transition sm:w-56",
            "placeholder:text-muted-foreground",
            "focus:border-primary/60 focus:ring-2 focus:ring-primary/20",
            s.query.trim() !== "" && "border-primary/40 bg-primary/5",
          )}
        />
      </div>

      {filterControls}

      {/* 重置 */}
      {isDirty && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => s.clear()}
          className="h-8 gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          清空筛选
        </Button>
      )}

      <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={() => s.reset()}>恢复默认</Button>

      {actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}
    </div>

    <MobileFilterSheet
      title="筛选放映"
      description="搜索标题、关键词，或按状态、主体、标签和排序筛选。"
      searchValue={s.query}
      onSearchChange={s.setQuery}
      searchPlaceholder="搜索标题、关键词"
      filters={filterControls}
      activeCount={activeCount}
      dirty={isDirty}
      onClear={() => s.clear()}
      onReset={() => s.reset()}
      actions={actions}
    />
    </>
  );
}
