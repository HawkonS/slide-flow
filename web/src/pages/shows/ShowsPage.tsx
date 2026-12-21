import * as React from "react";
import { usePublicConfig, useSceneFilters } from "@/lib/tag-defaults";
import { useOpenDetail, useRestoreListScroll } from "@/lib/detail-navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownUp, Check, ChevronDown, ClipboardList, FolderTree, ListChecks, MonitorPlay, Plus, Tags, Trash2, X } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ShowCard } from "@/components/show/ShowCard";
import { ShowListView } from "@/components/show/ShowListView";
import { ShowFilters } from "@/components/show/ShowFilters";
import { ShowEditDialog } from "@/components/show/ShowEditDialog";
import { ShowSortDialog, type ShowSortDialogGroup } from "@/components/show/ShowSortDialog";
import {
  DeleteScopeDialog,
  type DeleteScope,
} from "@/components/common/DeleteScopeDialog";
import { ConfirmDialog, PromptDialog } from "@/components/common/ConfirmDialog";
import { ListFooter } from "@/components/common/ListFooter";
import { PageMetrics } from "@/components/common/PageMetrics";
import { PageHeader } from "@/components/common/PageHeader";
import { ResultsLoadingSkeleton } from "@/components/common/PageLoadingSkeleton";
import { api, apiWithTimeout } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { toast } from "sonner";
import { isAdminRole, serializeTags, Show } from "@/lib/types";
import { useResponsiveGrid } from "@/lib/use-grid-layout";
import { DEFAULT_SORT_KEY } from "@/lib/constants";
import { type PaginatedResponse, usePaginatedQuery } from "@/lib/use-paginated-query";
import { readShowCreateDraft, showCreateDraftKey, type ShowCreateDraft } from "@/lib/show-create-draft";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ViewModeSwitch } from "@/components/common/ViewModeSwitch";
import { LibraryVisibilityIndicator } from "@/components/common/LibraryVisibilityDialog";
import { useLibraryVisibility } from "@/lib/library-visibility";
import {
  groupStandardShowsBySecondaryCategory,
  type StandardShowOrderState,
} from "@/lib/standard-show-groups";

/* ---- URL 持久化状态类型与默认值 ---- */
interface ShowUrlState {
  q: string;
  sub: string;
  sta: string;
  perm: string;
  tags: string[];
  tm: string;
  sort: string;
  p: number;
  view: "card" | "list";
}

const URL_DEFAULTS: ShowUrlState = {
  q: "", sub: "all", sta: "all", perm: "all",
  tags: [], tm: "all", sort: DEFAULT_SORT_KEY, p: 1, view: "card",
};

const STANDARD_SHOW_URL_DEFAULTS: ShowUrlState = {
  ...URL_DEFAULTS,
  sort: "custom_asc",
};

const EMPTY_SHOWS: Show[] = [];
const EMPTY_TAGS: string[] = [];

type ShowListParams = Record<string, string | number | boolean | undefined>;

async function fetchAllShowPages(
  params: ShowListParams,
  signal: AbortSignal,
): Promise<PaginatedResponse<Show>> {
  const fetchPage = (pageNumber: number) =>
    apiWithTimeout<PaginatedResponse<Show>>(
      "/api/shows",
      {
        signal,
        params: { ...params, page: pageNumber, page_size: 200 },
      },
      20_000,
    );
  const first = await fetchPage(1);
  const pageCount = Math.ceil(first.total / 200);
  const rest = pageCount > 1
    ? await Promise.all(
        Array.from({ length: pageCount - 1 }, (_, index) => fetchPage(index + 2)),
      )
    : [];
  return {
    ...first,
    items: [first.items, ...rest.map((result) => result.items)].flat(),
  };
}

export interface ShowsPageProps {
  standardOnly?: boolean;
}

export function ShowsPage({ standardOnly = false }: ShowsPageProps) {
  const { user } = useAuth();
  const { mode: libraryVisibilityMode } = useLibraryVisibility();
  const navigate = useNavigate();
  const openDetail = useOpenDetail();
  const queryClient = useQueryClient();
  const publicConfig = usePublicConfig();
  const categoryDisplay = standardOnly
    ? (publicConfig.data?.standard_show_category ?? "").trim()
    : "";
  const groupedDisplay = categoryDisplay !== "";

  // 分页
  const contentRef = React.useRef<HTMLDivElement>(null);
  // 标准放映与标准模板共用同一套网格和卡片尺寸；分类展示时与模板页一样缩进 16px。
  const { pageSize: cardPageSize, gridStyle, ready: gridReady } = useResponsiveGrid(
    contentRef,
    standardOnly ? { widthOffset: groupedDisplay ? 16 : 0 } : undefined,
  );
  const [listPageSize, setListPageSize] = React.useState(12);
  const [listPageReady, setListPageReady] = React.useState(false);
  React.useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const compute = () => {
      if (el.clientHeight) {
        setListPageSize(Math.max(5, Math.floor((el.clientHeight - 42) / 48)));
        setListPageReady(true);
      }
    };
    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 筛选 + 页码统一编码到 URL ?s=…
  const { state: urlState, setState: setUrlState, filters, ready: filtersReady } = useSceneFilters(
    standardOnly ? "standard_show_list" : "show_list",
    standardOnly ? STANDARD_SHOW_URL_DEFAULTS : URL_DEFAULTS,
  );
  const viewMode = standardOnly ? "card" : urlState.view === "list" ? "list" : "card";
  const pageSize = viewMode === "list" ? listPageSize : cardPageSize;
  const queryReady = filtersReady && (viewMode === "list" ? listPageReady : gridReady);
  // 显式 URL 状态不等待默认筛选配置，但标准放映仍需先知道是否启用分类展示，
  // 避免先发一次平铺分页请求再改发完整列表请求。
  const configReady = !standardOnly || !publicConfig.isPending;
  const listQueryReady = queryReady && configReady;
  const setViewMode = (view: "card" | "list") => {
    if (standardOnly) return;
    setUrlState((prev) => ({ ...prev, view, p: 1 }));
  };

  const page = urlState.p;
  const setPage = React.useCallback(
    (action: React.SetStateAction<number>) => {
      setUrlState((prev) => ({
        ...prev,
        p: typeof action === "function" ? action(prev.p) : action,
      }));
    },
    [setUrlState],
  );

  // 构建后端查询参数
  const apiParams = React.useMemo(
    () => ({
      search: filters.query.trim() || undefined,
      subject: filters.subject !== "all" ? filters.subject : undefined,
      status: filters.status !== "all" ? filters.status : undefined,
      permission: standardOnly ? undefined : filters.permission !== "all" ? filters.permission : undefined,
      tags: filters.tags.length > 0 ? serializeTags(filters.tags) : undefined,
      tags_mode: filters.tagsMode,
      sort: filters.sort,
      standard_only: standardOnly || undefined,
      library: standardOnly ? undefined : true,
    }),
    [filters, standardOnly],
  );

  const {
    items: shows,
    total,
    totalPages,
    allTags: tags,
    allSubjects: subjects,
    isLoading,
    isFetching,
    isError,
    error,
  } = usePaginatedQuery<Show>({
    url: "/api/shows",
    queryKeyPrefix: "shows",
    params: apiParams,
    page,
    pageSize,
    enabled: listQueryReady && !groupedDisplay,
  });

  // 分类展示需要按标签完整分组，加载全部筛选结果（每页 200 条）。
  const groupedShowsQuery = useQuery({
    queryKey: ["shows", "grouped", JSON.stringify(apiParams), categoryDisplay],
    queryFn: ({ signal }) => fetchAllShowPages(apiParams, signal),
    enabled: listQueryReady && groupedDisplay,
  });
  const standardOrderQuery = useQuery({
    queryKey: ["shows", "standard-order"],
    queryFn: () => api<StandardShowOrderState>("/api/shows/standard-order"),
    enabled: standardOnly,
    staleTime: 30_000,
  });

  const displayedShows = groupedDisplay ? groupedShowsQuery.data?.items ?? EMPTY_SHOWS : shows;
  const displayedTotal = groupedDisplay ? groupedShowsQuery.data?.total ?? 0 : total;
  const displayedIsLoading = groupedDisplay ? groupedShowsQuery.isLoading : isLoading;
  const displayedIsFetching = groupedDisplay ? groupedShowsQuery.isFetching : isFetching;
  const displayedIsError = groupedDisplay ? groupedShowsQuery.isError : isError;
  const displayedError = groupedDisplay ? groupedShowsQuery.error : error;
  const displayTags = groupedDisplay ? groupedShowsQuery.data?.all_tags ?? EMPTY_TAGS : tags;
  const displaySubjects = groupedDisplay ? groupedShowsQuery.data?.all_subjects ?? EMPTY_TAGS : subjects;
  const groupedShows = React.useMemo(
    () => groupedDisplay
      ? groupStandardShowsBySecondaryCategory(
          groupedShowsQuery.data?.items ?? EMPTY_SHOWS,
          categoryDisplay,
          standardOrderQuery.data,
        )
      : [],
    [groupedDisplay, groupedShowsQuery.data?.items, categoryDisplay, standardOrderQuery.data],
  );

  useRestoreListScroll(listQueryReady && !displayedIsLoading && !displayedIsFetching && !displayedIsError);

  // 页码越界检查
  // 增加 page !== 1 守卫，避免与其他 setPage 调用产生竞态、
  // 也避免页码已为 1 时仍然触发一次不必要的 setState。
  React.useEffect(() => {
    if (totalPages > 0 && page > totalPages && page !== 1) {
      setPage(1);
    }
  }, [page, totalPages, setPage]);

  // 详情按需加载（完整数据含所有资源）
  const [editShow, setEditShow] = React.useState<Show | null>(null);
  const [editOpen, setEditOpen] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState<Show | null>(null);
  const [singleDeleteTarget, setSingleDeleteTarget] = React.useState<Show | null>(null);
  const [duplicateTarget, setDuplicateTarget] = React.useState<Show | null>(null);
  const [duplicateName, setDuplicateName] = React.useState("");
  const [duplicatePending, setDuplicatePending] = React.useState(false);
  const [selectedIds, setSelectedIds] = React.useState<Set<number>>(new Set());
  const [manageableIds, setManageableIds] = React.useState<Set<number>>(new Set());
  const showCacheRef = React.useRef<Map<number, Show>>(new Map());
  const [selectingAll, setSelectingAll] = React.useState(false);
  const [batchDeleteOpen, setBatchDeleteOpen] = React.useState(false);
  const [batchDeleting, setBatchDeleting] = React.useState(false);
  const [sortOpen, setSortOpen] = React.useState(false);
  const canManageStandardSort = standardOnly && isAdminRole(user?.role);
  const sortShowsQuery = useQuery({
    queryKey: ["shows", "standard-sort-list"],
    queryFn: ({ signal }) => fetchAllShowPages({ standard_only: true, sort: "custom_asc" }, signal),
    enabled: standardOnly && sortOpen,
  });
  const sortDialogGroups = React.useMemo<ShowSortDialogGroup[]>(() => {
    const items = sortShowsQuery.data?.items ?? EMPTY_SHOWS;
    if (groupedDisplay) {
      return groupStandardShowsBySecondaryCategory(
        items,
        categoryDisplay,
        standardOrderQuery.data,
      ).map((group) => ({ label: group.name, shows: group.shows }));
    }
    return items.length > 0 ? [{ label: "全部放映", shows: items }] : [];
  }, [sortShowsQuery.data?.items, groupedDisplay, categoryDisplay, standardOrderQuery.data]);
  const [draft, setDraft] = React.useState<ShowCreateDraft | null>(() =>
    readShowCreateDraft(user?.id),
  );
  const [draftOpen, setDraftOpen] = React.useState(false);

  const refreshDraft = React.useCallback(() => {
    setDraft(readShowCreateDraft(user?.id));
  }, [user?.id]);

  React.useEffect(() => {
    refreshDraft();
    window.addEventListener("focus", refreshDraft);
    return () => window.removeEventListener("focus", refreshDraft);
  }, [refreshDraft]);

  const clearDraft = () => {
    if (!user?.id) return;
    localStorage.removeItem(showCreateDraftKey(user.id));
    setDraft(null);
    setDraftOpen(false);
    toast.success("放映草稿已删除");
  };

  const standardMutation = useMutation({
    mutationFn: (show: Show) =>
      api<{ ok: boolean; standard: boolean }>(`/api/admin/shows/${show.id}/standard`, {
        method: "PATCH",
        json: { standard: !show.is_standard },
      }),
    onSuccess: (data) => {
      toast.success(data.standard ? "已设为标准放映" : "已取消标准放映");
      queryClient.invalidateQueries({ queryKey: ["shows"] });
    },
    onError: (err: Error) => toast.error(err.message || "标准放映设置失败"),
  });

  const deleteMutation = useMutation({
    mutationFn: ({ id, scope }: { id: number; scope: DeleteScope }) =>
      api<{ ok: boolean }>(`/api/shows/${id}?scope=${scope}`, {
        method: "DELETE",
      }),
    onSuccess: (_data, { scope }) => {
      toast.success(scope === "all" ? "放映及全部版本已删除" : "放映已删除");
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: ["shows"] });
      // 首页置顶卡片与统计也依赖放映数据，删除后需同步失效，
      // 否则 30s staleTime 内回到首页仍会看到已删除的放映
      queryClient.invalidateQueries({ queryKey: ["home", "pins"] });
      queryClient.invalidateQueries({ queryKey: ["home", "stats"] });
    },
    onError: (err: Error) => toast.error(err.message || "删除失败"),
  });

  const fetchFullShow = React.useCallback(async (s: Show): Promise<Show> => {
    if (s.resources?.length && s.visible_user_ids) return s;
    const res = await api<{ show: Show }>(`/api/shows/${s.id}`);
    return res.show;
  }, []);

  const handleOpenDetail = (s: Show) => {
    openDetail(`/shows/${s.id}`);
  };

  const handleEdit = async (s: Show) => {
    const full = await fetchFullShow(s);
    setEditShow(full);
    setEditOpen(true);
  };

  const handleDelete = (show: Show) => {
    // 多版本放映：弹窗让用户选择删除范围
    if (show.has_other_versions) {
      setDeleteTarget(show);
      return;
    }
    setSingleDeleteTarget(show);
  };

  const handleDuplicate = (show: Show) => {
    setDuplicateTarget(show);
    setDuplicateName(`${show.name} - 副本`);
  };

  const submitDuplicate = async () => {
    if (!duplicateTarget || !duplicateName.trim()) return;
    setDuplicatePending(true);
    try {
      await api(`/api/shows/${duplicateTarget.id}/duplicate`, {
        method: "POST",
        json: { name: duplicateName.trim() },
      });
      toast.success("副本已创建");
      setDuplicateTarget(null);
      queryClient.invalidateQueries({ queryKey: ["shows"] });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "创建副本失败");
    } finally {
      setDuplicatePending(false);
    }
  };

  const clearSelection = React.useCallback(() => {
    setSelectedIds(new Set());
    setManageableIds(new Set());
    showCacheRef.current.clear();
  }, []);

  const previousLibraryVisibilityMode = React.useRef(libraryVisibilityMode);
  React.useEffect(() => {
    if (!libraryVisibilityMode) return;
    if (
      previousLibraryVisibilityMode.current
      && previousLibraryVisibilityMode.current !== libraryVisibilityMode
    ) {
      clearSelection();
      if (!standardOnly) setPage(1);
    }
    previousLibraryVisibilityMode.current = libraryVisibilityMode;
  }, [libraryVisibilityMode, clearSelection, setPage, standardOnly]);

  const selectionKey = JSON.stringify([apiParams, libraryVisibilityMode]);
  const previousSelectionKey = React.useRef(selectionKey);
  React.useEffect(() => {
    if (previousSelectionKey.current !== selectionKey) {
      previousSelectionKey.current = selectionKey;
      clearSelection();
    }
  }, [selectionKey, clearSelection]);

  React.useEffect(() => {
    if (viewMode === "card") clearSelection();
  }, [viewMode, clearSelection]);

  React.useEffect(() => {
    shows.forEach((show) => showCacheRef.current.set(show.id, show));
    setManageableIds((previous) => {
      const next = new Set(previous);
      shows.forEach((show) => {
        if (show.can_manage) next.add(show.id);
        else next.delete(show.id);
      });
      return next;
    });
  }, [shows]);

  const toggleSelect = (id: number) => setSelectedIds((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const togglePage = (checked: boolean) => setSelectedIds((previous) => {
    const next = new Set(previous);
    shows.forEach((show) => {
      if (checked) next.add(show.id);
      else next.delete(show.id);
    });
    return next;
  });

  const allPageSelected = shows.length > 0 && shows.every((show) => selectedIds.has(show.id));
  const somePageSelected = shows.some((show) => selectedIds.has(show.id)) && !allPageSelected;
  const allManageable = selectedIds.size > 0 && [...selectedIds].every((id) => manageableIds.has(id));

  const selectAll = async () => {
    setSelectingAll(true);
    try {
      const pageSizeForSelection = 200;
      const first = await api<{ items: Show[]; total: number }>("/api/shows", {
        params: { ...apiParams, page: 1, page_size: pageSizeForSelection },
      });
      const pages = Math.ceil(first.total / pageSizeForSelection);
      const rest = pages > 1
        ? await Promise.all(Array.from({ length: pages - 1 }, (_, index) => api<{ items: Show[] }>("/api/shows", {
          params: { ...apiParams, page: index + 2, page_size: pageSizeForSelection },
        })))
        : [];
      const allShows = [first, ...rest].flatMap((result) => result.items);
      const allIds = allShows.map((show) => show.id);
      allShows.forEach((show) => showCacheRef.current.set(show.id, show));
      setSelectedIds(new Set(allIds));
      setManageableIds(new Set(allShows.filter((show) => show.can_manage).map((show) => show.id)));
      toast.success(`已选中当前筛选的 ${allIds.length} 个放映`);
    } catch (err) {
      toast.error((err as Error).message || "全选失败");
    } finally {
      setSelectingAll(false);
    }
  };

  const deleteSelected = async (scope: DeleteScope) => {
    if (!allManageable || batchDeleting) return;
    setBatchDeleting(true);
    const ids = [...selectedIds];
    const succeeded: number[] = [];
    let failed = 0;
    try {
      for (let i = 0; i < ids.length; i += 8) {
        const results = await Promise.allSettled(ids.slice(i, i + 8).map((id) =>
          api(`/api/shows/${id}?scope=${scope}`, { method: "DELETE" }),
        ));
        results.forEach((result, index) => {
          if (result.status === "fulfilled") succeeded.push(ids[i + index]);
          else failed++;
        });
      }
      setSelectedIds((previous) => {
        const next = new Set(previous);
        succeeded.forEach((id) => next.delete(id));
        return next;
      });
      if (failed) toast.error(`${failed} 个放映删除失败，请重试`);
      else toast.success(`已删除 ${succeeded.length} 个放映${scope === "all" ? "及其全部版本" : "当前版本"}`);
      setBatchDeleteOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["shows"] });
      queryClient.invalidateQueries({ queryKey: ["home", "pins"] });
      queryClient.invalidateQueries({ queryKey: ["home", "stats"] });
    } finally {
      setBatchDeleting(false);
    }
  };


  return (
    <div className="page-shell">
      <PageHeader
        title={standardOnly ? "标准放映" : "放映素材"}
        description={
          standardOnly
            ? groupedDisplay
              ? `由组织确认的对外标准版本，按「${categoryDisplay}」的二级标签浏览标准放映。`
              : "由组织确认的对外标准版本，按主体、标签和状态浏览标准放映。"
            : "按主体、标签和状态快速查找并管理放映素材。"
        }
        count={displayedTotal > 0 ? `共 ${displayedTotal} 条` : "共 0 条"}
        actions={standardOnly ? (
          <>
            {canManageStandardSort && (
              <Button
                variant="outline"
                size="sm"
                className="h-9 gap-1.5"
                onClick={() => setSortOpen(true)}
              >
                <ArrowDownUp className="h-3.5 w-3.5" />排序
              </Button>
            )}
            <Button size="sm" className="h-9 gap-1.5" asChild>
              <Link to="/manage/shows">
                <MonitorPlay className="h-3.5 w-3.5" />查看全部放映
              </Link>
            </Button>
          </>
        ) : (
          <>
            <LibraryVisibilityIndicator />
            <ViewModeSwitch value={viewMode} onChange={setViewMode} label="放映视图" />
          </>
        )}
      />

      {standardOnly && (
        <PageMetrics
          ariaLabel="标准放映统计"
          items={[
            { label: "放映", value: displayedTotal, icon: MonitorPlay },
            { label: "主体", value: displaySubjects.length, icon: FolderTree },
            { label: "标签", value: displayTags.length, icon: Tags },
          ]}
        />
      )}

      <ShowFilters
        filters={filters}
        subjects={displaySubjects}
        tags={displayTags}
        hidePermission={standardOnly}
        defaultSort={standardOnly ? "custom_asc" : DEFAULT_SORT_KEY}
        showCustomSort={standardOnly}
        actions={
          user && !standardOnly ? (
            <>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setDraftOpen(true)}
                className="h-8 gap-1.5 px-3 text-sm"
              >
                <ClipboardList className="h-3.5 w-3.5" />
                草稿箱
                {draft && <span className="rounded-full bg-primary px-1.5 text-[10px] leading-4 text-primary-foreground">1</span>}
              </Button>
              <Button
                size="sm"
                onClick={() => navigate("/manage/shows/new")}
                className="h-8 gap-1.5 px-3 text-sm"
              >
                <Plus className="h-3.5 w-3.5" />
                创建放映
              </Button>
            </>
          ) : null
        }
      />

      {viewMode === "list" && !standardOnly && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Checkbox checked={allPageSelected ? true : somePageSelected ? "indeterminate" : false} onCheckedChange={(checked) => togglePage(checked === true)} aria-label="选择本页放映" />
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" className="h-7 gap-1 px-1">选择 <ChevronDown className="h-3.5 w-3.5" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => togglePage(true)}><Check className="mr-2 h-4 w-4" />全选本页</DropdownMenuItem>
              <DropdownMenuItem onSelect={selectAll} disabled={total === 0 || selectingAll}><ListChecks className="mr-2 h-4 w-4" />全选所有筛选结果 ({total})</DropdownMenuItem>
              <DropdownMenuItem onSelect={clearSelection}><X className="mr-2 h-4 w-4" />清空选择</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {selectedIds.size > 0 && <>
            <span className="text-muted-foreground">已选 <span className="font-medium text-primary">{selectedIds.size}</span> 个</span>
            <Button variant="ghost" size="sm" className="h-7 px-1" onClick={clearSelection}>清空</Button>
          </>}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" className="h-8 gap-1 text-destructive hover:text-destructive" disabled={!allManageable} title={selectedIds.size && !allManageable ? "批量删除仅支持所选放映全部可管理时使用" : undefined} onClick={() => setBatchDeleteOpen(true)}>
              <Trash2 className="h-3.5 w-3.5" />批量删除
            </Button>
          </div>
        </div>
      )}

      {/* 内容区 */}
      <div ref={contentRef} data-list-scroll="results" className="min-h-0 flex-1 overflow-auto">
        {!listQueryReady || displayedIsLoading ? (
          <ResultsLoadingSkeleton viewMode={viewMode} count={pageSize} gridStyle={gridStyle} />
        ) : displayedIsError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            加载失败：{displayedError?.message || "未知错误"}
          </div>
        ) : displayedShows.length === 0 ? (
          <div className="rounded-md border border-dashed py-16 text-center text-sm text-muted-foreground">
            {standardOnly ? "暂无标准放映" : "没有匹配的放映素材"}
          </div>
        ) : groupedDisplay ? (
          <div className="flex flex-col gap-10 pb-4">
            {groupedShows.map((group) => (
              <section key={group.name} className="space-y-5">
                <div className="flex items-center gap-3">
                  <span className="inline-block h-6 w-1 rounded-full bg-primary" />
                  <h2 className="text-lg font-semibold tracking-tight">{group.name}</h2>
                  <span className="rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                    {group.shows.length}
                  </span>
                </div>
                <div className="pl-4">
                  <div className="grid content-start" style={gridStyle}>
                    {group.shows.map((s) => (
                      <ShowCard key={s.id} show={s} onOpen={handleOpenDetail} size="template" />
                    ))}
                  </div>
                </div>
              </section>
            ))}
          </div>
        ) : (
          viewMode === "list" ? (
            <ShowListView
              shows={displayedShows}
              onOpen={handleOpenDetail}
              onEdit={standardOnly ? undefined : handleEdit}
              onDuplicate={standardOnly ? undefined : handleDuplicate}
              onIterate={standardOnly ? undefined : (s) => openDetail(`/shows/${s.id}/iterate`)}
              onDelete={standardOnly ? undefined : handleDelete}
              onToggleStandard={standardOnly ? undefined : (show) => standardMutation.mutate(show)}
              selectedIds={standardOnly ? undefined : selectedIds}
              allPageSelected={standardOnly ? undefined : allPageSelected}
              somePageSelected={standardOnly ? undefined : somePageSelected}
              onToggle={standardOnly ? undefined : toggleSelect}
              onTogglePage={standardOnly ? undefined : togglePage}
            />
          ) : (
            <div className="grid content-start" style={gridStyle}>
              {displayedShows.map((s) => (
                <ShowCard
                  key={s.id}
                  show={s}
                  onOpen={handleOpenDetail}
                  onEdit={standardOnly ? undefined : handleEdit}
                  onDuplicate={standardOnly ? undefined : handleDuplicate}
                  onIterate={standardOnly ? undefined : () => openDetail(`/shows/${s.id}/iterate`)}
                  onDelete={standardOnly ? undefined : handleDelete}
                  onToggleStandard={standardOnly ? undefined : (show) => standardMutation.mutate(show)}
                  size={standardOnly ? "template" : "default"}
                />
              ))}
            </div>
          ))}
      </div>

      {/* 分页条 */}
      {!groupedDisplay && (
        <ListFooter
          page={page}
          pageSize={pageSize}
          total={listQueryReady && !isLoading && !isError && shows.length > 0 ? total : 0}
          onPageChange={setPage}
          loading={isLoading}
        />
      )}

      <ShowEditDialog
        open={editOpen}
        onOpenChange={(open) => {
          setEditOpen(open);
          if (!open) setEditShow(null);
        }}
        show={editShow}
        tagSuggestions={displayTags}
        subjectSuggestions={displaySubjects}
      />

      <ShowSortDialog
        open={sortOpen}
        onOpenChange={setSortOpen}
        category={groupedDisplay ? categoryDisplay : ""}
        groups={sortDialogGroups}
        loading={sortShowsQuery.isLoading || (groupedDisplay && standardOrderQuery.isLoading)}
        onSaved={() => filters.setSort("custom_asc")}
      />

      <Dialog open={draftOpen} onOpenChange={setDraftOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>放映草稿箱</DialogTitle>
            <DialogDescription>继续编辑上次暂存的创建流程，或删除不再需要的草稿。</DialogDescription>
          </DialogHeader>
          {draft ? (
            <div className="rounded-md border bg-muted/20 p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate font-medium">{draft.form.name?.trim() || "未命名放映"}</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    第 {draft.step + 1} 步：{["填写信息", "选择素材", "排序确认"][draft.step]} · 已选 {draft.resourceIds.length} 页
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {draft.savedAt ? `最近暂存：${new Date(draft.savedAt).toLocaleString("zh-CN")}` : "尚未记录暂存时间"}
                  </p>
                </div>
                <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0 text-destructive hover:text-destructive" onClick={clearDraft} aria-label="删除放映草稿" title="删除草稿">
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </div>
          ) : (
            <div className="rounded-md border border-dashed py-10 text-center text-sm text-muted-foreground">
              暂无放映草稿
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDraftOpen(false)}>关闭</Button>
            {draft && (
              <Button type="button" onClick={() => navigate("/manage/shows/new")}>继续编辑</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={batchDeleteOpen} onOpenChange={(open) => { if (!batchDeleting) setBatchDeleteOpen(open); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>批量删除放映</DialogTitle>
            <DialogDescription>
              已选择 {selectedIds.size} 个放映。多版本放映请选择删除当前版本或全部版本，此操作不可恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-col gap-2 sm:flex-col sm:items-stretch">
            <Button type="button" variant="outline" className="text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={batchDeleting} onClick={() => void deleteSelected("latest")}>
              仅删除当前版本
            </Button>
            <Button type="button" variant="destructive" disabled={batchDeleting} onClick={() => void deleteSelected("all")}>
              {batchDeleting ? "删除中…" : "删除全部版本"}
            </Button>
            <Button type="button" variant="ghost" disabled={batchDeleting} onClick={() => setBatchDeleteOpen(false)}>取消</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {singleDeleteTarget && (
        <ConfirmDialog
          open={singleDeleteTarget !== null}
          onOpenChange={(open) => { if (!open) setSingleDeleteTarget(null); }}
          title="删除放映"
          description={`确定要删除放映「${singleDeleteTarget.name}」吗？此操作不可恢复。`}
          confirmLabel="删除放映"
          destructive
          loading={deleteMutation.isPending}
          onConfirm={() => {
            const target = singleDeleteTarget;
            deleteMutation.mutate({ id: target.id, scope: "latest" }, { onSuccess: () => setSingleDeleteTarget(null) });
          }}
        />
      )}

      <PromptDialog
        open={duplicateTarget !== null}
        onOpenChange={(open) => { if (!open && !duplicatePending) setDuplicateTarget(null); }}
        title="创建放映副本"
        description="副本会复制当前放映的页面顺序和版本配置，创建后可继续编辑。"
        label="副本名称"
        value={duplicateName}
        onValueChange={setDuplicateName}
        confirmLabel="创建副本"
        loading={duplicatePending}
        onConfirm={() => void submitDuplicate()}
      />

      <DeleteScopeDialog
        open={deleteTarget != null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        entityLabel="放映"
        name={deleteTarget?.name ?? ""}
        versionCount={deleteTarget?.version_count ?? deleteTarget?.version_no ?? 1}
        latestVersionNo={deleteTarget?.latest_version_no ?? deleteTarget?.version_no}
        loading={deleteMutation.isPending}
        onDelete={(scope) => {
          if (deleteTarget) {
            deleteMutation.mutate({ id: deleteTarget.id, scope });
          }
        }}
      />
    </div>
  );
}
