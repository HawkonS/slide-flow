import * as React from "react";
import { useSceneFilters } from "@/lib/tag-defaults";
import { useOpenDetail, useRestoreListScroll } from "@/lib/detail-navigation";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Copy, Download, ListChecks, Loader2, Pencil, Plus, Sparkles, Trash2, Type, Upload, Wrench, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ResourceCard } from "@/components/resource/ResourceCard";
import { ResourceListView } from "@/components/resource/ResourceListView";
import { ResourceFilters } from "@/components/resource/ResourceFilters";
import { api } from "@/lib/api";
import { isChunkLoadError } from "@/lib/chunk-recovery";
import { useAuth } from "@/lib/auth";
import { serializeTags } from "@/lib/types";
import { Resource, ResourceVersion, Show } from "@/lib/types";
import { useResponsiveGrid } from "@/lib/use-grid-layout";
import { DEFAULT_SORT_KEY } from "@/lib/constants";
import { usePaginatedQuery } from "@/lib/use-paginated-query";
import { ListFooter } from "@/components/common/ListFooter";
import { PageHeader } from "@/components/common/PageHeader";
import { ViewModeSwitch } from "@/components/common/ViewModeSwitch";
import { ResultsLoadingSkeleton } from "@/components/common/PageLoadingSkeleton";
import { LibraryVisibilityIndicator } from "@/components/common/LibraryVisibilityDialog";
import { useLibraryVisibility } from "@/lib/library-visibility";

/* ---- URL 持久化状态类型与默认值 ---- */
interface ResourceUrlState {
  q: string;
  sub: string;
  sta: string;
  perm: string;
  rc: string;
  rp: string;
  tags: string[];
  tm: string;
  sort: string;
  p: number;
  view: "card" | "list";
}

const URL_DEFAULTS: ResourceUrlState = {
  q: "", sub: "all", sta: "all", perm: "all",
  rc: "all", rp: "all", tags: [], tm: "all",
  sort: DEFAULT_SORT_KEY, p: 1, view: "card",
};

export function ResourcesPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const openDetail = useOpenDetail();
  const queryClient = useQueryClient();
  const { mode: libraryVisibilityMode } = useLibraryVisibility();

  // 列数与每页大小由共享 hook 按容器宽度连续计算
  const contentRef = React.useRef<HTMLDivElement>(null);
  const { pageSize: cardPageSize, gridStyle, ready: gridReady } = useResponsiveGrid(contentRef);
  const [listPageSize, setListPageSize] = React.useState(12);
  const [listPageReady, setListPageReady] = React.useState(false);
  React.useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const compute = () => {
      if (el.clientHeight) {
        setListPageSize(Math.max(5, Math.floor((el.clientHeight - 42) / 60)));
        setListPageReady(true);
      }
    };
    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 筛选 + 页码统一编码到 URL ?s=…
  const { state: urlState, setState: setUrlState, filters, ready: filtersReady } = useSceneFilters("resource_list", URL_DEFAULTS);
  const viewMode = urlState.view === "list" ? "list" : "card";
  const pageSize = viewMode === "list" ? listPageSize : cardPageSize;
  const queryReady = filtersReady && (viewMode === "list" ? listPageReady : gridReady);
  const setViewMode = (view: "card" | "list") => {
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
      permission: filters.permission !== "all" ? filters.permission : undefined,
      remark_common: filters.remarkCommon !== "all" ? filters.remarkCommon : undefined,
      remark_personal: filters.remarkPersonal !== "all" ? filters.remarkPersonal : undefined,
      tags: filters.tags.length > 0 ? serializeTags(filters.tags) : undefined,
      tags_mode: filters.tagsMode,
      sort: filters.sort,
      library: true,
    }),
    [filters],
  );

  const {
    items: resources,
    total,
    totalPages,
    allTags: tags,
    allSubjects: subjects,
    isLoading,
    isFetching,
    isError,
    error,
    refetch,
  } = usePaginatedQuery<Resource>({
    url: "/api/resources",
    queryKeyPrefix: "resources",
    params: apiParams,
    page,
    pageSize,
    enabled: queryReady,
  });

  useRestoreListScroll(queryReady && !isLoading && !isFetching && !isError);

  // 页码越界检查
  // 增加 page !== 1 守卫，避免与其他 setPage 调用产生竞态、
  // 也避免页码已为 1 时仍然触发一次不必要的 setState。
  React.useEffect(() => {
    if (totalPages > 0 && page > totalPages && page !== 1) {
      setPage(1);
    }
  }, [page, totalPages, setPage]);

  const [editResource, setEditResource] = React.useState<Resource | null>(null);
  const [deletionResource, setDeletionResource] = React.useState<Resource | null>(null);
  const [editOpen, setEditOpen] = React.useState(false);
  const [downloadCtx, setDownloadCtx] = React.useState<
    { resource: Resource; version: ResourceVersion } | null
  >(null);
  const [previewResource, setPreviewResource] = React.useState<Resource | null>(null);
  const [dialogComponents, setDialogComponents] = React.useState<{
    Edit?: typeof import("@/components/resource/ResourceEditDialog").ResourceEditDialog;
    Download?: typeof import("@/components/resource/ResourceDownloadDialog").ResourceDownloadDialog;
    Delete?: typeof import("@/components/resource/ResourceDeletionDialog").ResourceDeletionDialog;
    Preview?: typeof import("@/components/resource/ResourcePreviewDialog").ResourcePreviewDialog;
    BatchEdit?: typeof import("@/components/manage/BatchEditDialog").BatchEditDialog;
    BatchTagging?: typeof import("@/components/resource/BatchSmartTaggingDialog").BatchSmartTaggingDialog;
    BatchDownload?: typeof import("@/components/resource/ResourceBulkDownloadDialog").ResourceBulkDownloadDialog;
  }>({});
  const pendingDialog = React.useRef<AbortController | null>(null);
  const [dialogLoading, setDialogLoading] = React.useState<string | null>(null);
  const cancelDialogLoading = React.useCallback(() => {
    pendingDialog.current?.abort();
    pendingDialog.current = null;
    setDialogLoading(null);
  }, []);
  React.useEffect(() => () => {
    pendingDialog.current?.abort();
    pendingDialog.current = null;
  }, []);

  // 代码与完整元数据并行加载；取消、超时或离开页面后不再打开迟到的弹窗。
  const openDialog = React.useCallback(async (title: string, prepare: (signal: AbortSignal) => Promise<() => void>) => {
    pendingDialog.current?.abort();
    const controller = new AbortController();
    pendingDialog.current = controller;
    setDialogLoading(title);
    const timer = window.setTimeout(() => {
      controller.abort();
      if (pendingDialog.current === controller) {
        pendingDialog.current = null;
        setDialogLoading(null);
        toast.error("打开窗口超时，请检查网络后重试");
      }
    }, 12_000);
    controller.signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
    try {
      const apply = await prepare(controller.signal);
      if (!controller.signal.aborted) apply();
    } catch (err) {
      if (!controller.signal.aborted) {
        controller.abort();
        toast.error(!isChunkLoadError(err) && err instanceof Error ? err.message : "打开窗口失败，请检查网络后重试");
      }
    } finally {
      window.clearTimeout(timer);
      if (pendingDialog.current === controller) {
        pendingDialog.current = null;
        setDialogLoading(null);
      }
    }
  }, []);

  const fetchFullResource = React.useCallback(async (r: Resource, signal: AbortSignal): Promise<Resource> => {
    if (r.versions) return r;
    const res = await api<{ resource: Resource }>(`/api/resources/${r.id}`, { signal });
    return res.resource;
  }, []);

  const handleOpenDetail = (r: Resource) => {
    if (r.detail_token) openDetail(`/resources/${encodeURIComponent(r.detail_token)}`, apiParams);
  };

  const handleEdit = (r: Resource) => openDialog("正在打开编辑窗口", async (signal) => {
    const [{ ResourceEditDialog: Edit }, full] = await Promise.all([
      import("@/components/resource/ResourceEditDialog"), fetchFullResource(r, signal),
    ]);
    return () => {
      setDialogComponents((prev) => ({ ...prev, Edit }));
      setEditResource(full);
      setEditOpen(true);
    };
  });

  const handleDelete = (r: Resource) => openDialog("正在打开删除窗口", async (signal) => {
    const [{ ResourceDeletionDialog: Delete }, full] = await Promise.all([
      import("@/components/resource/ResourceDeletionDialog"), fetchFullResource(r, signal),
    ]);
    return () => {
      setDialogComponents((prev) => ({ ...prev, Delete }));
      setDeletionResource(full);
    };
  });

  const handleDownload = (r: Resource, version: ResourceVersion) => openDialog("正在打开下载窗口", async () => {
    const { ResourceDownloadDialog: Download } = await import("@/components/resource/ResourceDownloadDialog");
    return () => {
      setDialogComponents((prev) => ({ ...prev, Download }));
      setDownloadCtx({ resource: r, version });
    };
  });

  const handlePreview = (r: Resource) => openDialog("正在打开预览窗口", async () => {
    const { ResourcePreviewDialog: Preview } = await import("@/components/resource/ResourcePreviewDialog");
    return () => {
      setDialogComponents((prev) => ({ ...prev, Preview }));
      setPreviewResource(r);
    };
  });

  // 列表选择可跨页；筛选条件变化时清空，避免批量操作作用到隐藏的旧结果。
  const [selectedIds, setSelectedIds] = React.useState<Set<number>>(new Set());
  const [manageableIds, setManageableIds] = React.useState<Set<number>>(new Set());
  const resourceCacheRef = React.useRef<Map<number, Resource>>(new Map());
  const clearSelection = React.useCallback(() => {
    setSelectedIds(new Set());
    setManageableIds(new Set());
    resourceCacheRef.current.clear();
  }, []);
  const previousLibraryVisibilityMode = React.useRef(libraryVisibilityMode);
  React.useEffect(() => {
    if (!libraryVisibilityMode) return;
    if (
      previousLibraryVisibilityMode.current
      && previousLibraryVisibilityMode.current !== libraryVisibilityMode
    ) {
      clearSelection();
      setPage(1);
    }
    previousLibraryVisibilityMode.current = libraryVisibilityMode;
  }, [libraryVisibilityMode, clearSelection, setPage]);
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
    resources.forEach((r) => resourceCacheRef.current.set(r.id, r));
    setManageableIds((prev) => {
      const next = new Set(prev);
      resources.forEach((r) => { if (r.can_manage) next.add(r.id); else next.delete(r.id); });
      return next;
    });
  }, [resources]);

  const toggleSelect = (id: number) => setSelectedIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const togglePage = (checked: boolean) => setSelectedIds((prev) => {
    const next = new Set(prev);
    resources.forEach((r) => { if (checked) next.add(r.id); else next.delete(r.id); });
    return next;
  });
  const allPageSelected = resources.length > 0 && resources.every((r) => selectedIds.has(r.id));
  const somePageSelected = resources.some((r) => selectedIds.has(r.id)) && !allPageSelected;
  const allManageable = selectedIds.size > 0 && [...selectedIds].every((id) => manageableIds.has(id));
  const [selectingAll, setSelectingAll] = React.useState(false);
  const selectAll = async () => {
    setSelectingAll(true);
    try {
      const [all, managed] = await Promise.all([
        api<{ ids: number[] }>("/api/resources/ids", { params: apiParams }),
        api<{ ids: number[] }>("/api/resources/ids", { params: { ...apiParams, manageable_only: true } }),
      ]);
      setSelectedIds(new Set(all.ids));
      setManageableIds(new Set(managed.ids));
      toast.success(`已选中当前筛选的 ${all.ids.length} 项素材`);
    } catch (err) {
      toast.error((err as Error).message || "全选失败");
    } finally {
      setSelectingAll(false);
    }
  };

  const [batchEditOpen, setBatchEditOpen] = React.useState(false);
  const handleBatchEdit = () => openDialog("正在打开批量编辑窗口", async () => {
    const { BatchEditDialog: BatchEdit } = await import("@/components/manage/BatchEditDialog");
    return () => {
      setDialogComponents((prev) => ({ ...prev, BatchEdit }));
      setBatchEditOpen(true);
    };
  });
  const [batchTaggingOpen, setBatchTaggingOpen] = React.useState(false);
  const handleBatchTagging = () => openDialog("正在打开批量智能识别", async () => {
    const { BatchSmartTaggingDialog: BatchTagging } = await import("@/components/resource/BatchSmartTaggingDialog");
    return () => {
      setDialogComponents((prev) => ({ ...prev, BatchTagging }));
      setBatchTaggingOpen(true);
    };
  });
  const [batchDownloadOpen, setBatchDownloadOpen] = React.useState(false);
  const [batchDownloadIds, setBatchDownloadIds] = React.useState<number[]>([]);
  const [batchDownloadHints, setBatchDownloadHints] = React.useState<
    Record<number, { name: string; version_no: number }>
  >({});
  const handleBatchDownload = () => {
    const ids = [...selectedIds];
    const hints: Record<number, { name: string; version_no: number }> = {};
    ids.forEach((id) => {
      const resource = resourceCacheRef.current.get(id);
      if (resource) {
        hints[id] = {
          name: resource.name,
          version_no: resource.current?.version_no ?? resource.current_version ?? 1,
        };
      }
    });
    return openDialog("正在打开批量下载窗口", async () => {
      const { ResourceBulkDownloadDialog: BatchDownload } = await import("@/components/resource/ResourceBulkDownloadDialog");
      return () => {
        setDialogComponents((prev) => ({ ...prev, BatchDownload }));
        setBatchDownloadIds(ids);
        setBatchDownloadHints(hints);
        setBatchDownloadOpen(true);
      };
    });
  };
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const deleteSelected = async () => {
    if (!allManageable) return;
    setDeleting(true);
    try {
      await api("/api/resources/batch", { method: "DELETE", json: { resource_ids: [...selectedIds] } });
      toast.success(`已删除 ${selectedIds.size} 项素材`);
      clearSelection();
      setDeleteOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["resources"] });
    } catch (err) {
      toast.error((err as Error).message || "批量删除失败");
    } finally {
      setDeleting(false);
    }
  };

  const [addOpen, setAddOpen] = React.useState(false);
  const [adding, setAdding] = React.useState(false);
  const { data: showsData, isLoading: showsLoading } = useQuery({
    queryKey: ["shows"],
    queryFn: () => api<{ items: Show[] }>("/api/shows"),
    enabled: addOpen && !!user,
    staleTime: 60_000,
  });
  const addSelectedToShow = async (show: Show) => {
    setAddOpen(false);
    setAdding(true);
    const ids = [...selectedIds];
    const succeeded: number[] = [];
    let added = 0;
    try {
      // 限制并发，避免跨页全选后瞬间发送大量请求。
      for (let i = 0; i < ids.length; i += 8) {
        const results = await Promise.allSettled(ids.slice(i, i + 8).map((id) =>
          api<{ added: boolean }>(`/api/shows/${show.id}/resources/append`, { method: "POST", json: { resource_id: id } }),
        ));
        results.forEach((result, index) => {
          if (result.status === "fulfilled") {
            succeeded.push(ids[i + index]);
            if (result.value.added) added++;
          }
        });
      }
      if (succeeded.length < ids.length) toast.error(`${ids.length - succeeded.length} 项添加失败，可重试剩余选择`);
      else toast.success(`已添加 ${added} 项到「${show.name}」${ids.length > added ? `，${ids.length - added} 项原已存在` : ""}`);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        succeeded.forEach((id) => next.delete(id));
        return next;
      });
      await queryClient.invalidateQueries({ queryKey: ["shows"] });
    } catch (err) {
      toast.error((err as Error).message || "添加到放映失败");
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="page-shell">
      <PageHeader
        title="单页素材"
        description="按主体、标签和状态快速查找并管理单页素材。"
        count={!queryReady || isLoading ? "加载中…" : `共 ${total} 条`}
        actions={
          <>
            <LibraryVisibilityIndicator />
            <div className="hidden sm:flex"><ViewModeSwitch value={viewMode} onChange={setViewMode} /></div>
          </>
        }
      />

      <ResourceFilters
        filters={filters}
        subjects={subjects}
        tags={tags}
        viewSwitch={<ViewModeSwitch value={viewMode} onChange={setViewMode} />}
        actions={
          user ? (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label="治理"
                    className="h-8 gap-1.5 px-2.5 text-sm sm:px-3"
                  >
                    <Wrench className="h-3.5 w-3.5" />
                    <span className="hidden min-[360px]:inline">治理</span>
                    <ChevronDown className="h-3.5 w-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                  <DropdownMenuItem onSelect={() => navigate("/resources/duplicates")}>
                    <Copy className="mr-2 h-4 w-4" />
                    内容查重
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => navigate("/resources/titles")}>
                    <Type className="mr-2 h-4 w-4" />
                    名称提取
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                size="sm"
                aria-label="导入素材"
                onClick={() => navigate("/resources/import")}
                className="h-8 gap-1.5 px-2.5 text-sm sm:px-3"
              >
                <Upload className="h-3.5 w-3.5" />
                <span className="hidden min-[360px]:inline">导入素材</span>
              </Button>
            </>
          ) : null
        }
      />

      {viewMode === "list" && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Checkbox checked={allPageSelected ? true : somePageSelected ? "indeterminate" : false} onCheckedChange={(checked) => togglePage(checked === true)} aria-label="选择本页素材" />
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" className="h-7 gap-1 px-1">选择 <ChevronDown className="h-3.5 w-3.5" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => togglePage(true)}><Check className="mr-2 h-4 w-4" />全选本页</DropdownMenuItem>
              <DropdownMenuItem onSelect={selectAll} disabled={total === 0 || selectingAll}><ListChecks className="mr-2 h-4 w-4" />全选所有筛选结果 ({total})</DropdownMenuItem>
              <DropdownMenuItem onSelect={clearSelection}><X className="mr-2 h-4 w-4" />清空选择</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {selectedIds.size > 0 && <>
            <span className="text-muted-foreground">已选 <span className="font-medium text-primary">{selectedIds.size}</span> 项</span>
            <Button variant="ghost" size="sm" className="h-7 px-1" onClick={clearSelection}>清空</Button>
          </>}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="h-8 gap-1"
              disabled={!selectedIds.size || selectedIds.size > 1000 || !allManageable}
              title={
                selectedIds.size > 1000
                  ? "一次最多批量下载 1000 项素材"
                  : selectedIds.size > 0 && !allManageable
                    ? "批量下载仅支持所选素材全部可管理时使用"
                    : undefined
              }
              onClick={() => void handleBatchDownload()}
            >
              <Download className="h-3.5 w-3.5" />批量下载
            </Button>
            {user && <DropdownMenu open={addOpen} onOpenChange={setAddOpen}>
              <DropdownMenuTrigger asChild><Button variant="outline" size="sm" className="h-8 gap-1" disabled={!selectedIds.size || adding}><Plus className="h-3.5 w-3.5" />添加到放映</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {showsLoading ? <DropdownMenuItem disabled>加载中…</DropdownMenuItem> : (showsData?.items.filter((s) => s.can_manage) ?? []).length === 0 ? <DropdownMenuItem disabled>没有可管理的放映</DropdownMenuItem> : showsData?.items.filter((s) => s.can_manage).map((s) => <DropdownMenuItem key={s.id} onSelect={() => { void addSelectedToShow(s); }}>{s.name}</DropdownMenuItem>)}
              </DropdownMenuContent>
            </DropdownMenu>}
            <Button variant="outline" size="sm" className="h-8 gap-1" disabled={!allManageable} title={selectedIds.size && !allManageable ? "批量编辑仅支持所选素材全部可管理时使用" : undefined} onClick={handleBatchEdit}><Pencil className="h-3.5 w-3.5" />批量编辑</Button>
            <Button variant="outline" size="sm" aria-label="智能识别" className="h-8 gap-1" disabled={!allManageable || adding} title={selectedIds.size && !allManageable ? "智能识别仅支持所选素材全部可管理时使用" : "智能识别"} onClick={handleBatchTagging}><Sparkles className="h-3.5 w-3.5" /><span className="hidden sm:inline">智能识别</span></Button>
            <Button variant="outline" size="sm" className="h-8 gap-1 text-destructive hover:text-destructive" disabled={!allManageable} title={selectedIds.size && !allManageable ? "批量删除仅支持所选素材全部可管理时使用" : undefined} onClick={() => setDeleteOpen(true)}><Trash2 className="h-3.5 w-3.5" />批量删除</Button>
          </div>
        </div>
      )}

      {/* 内容区 */}
      <div ref={contentRef} data-list-scroll="results" className="min-h-0 flex-1 overflow-auto">
        {!queryReady || isLoading ? (
          <ResultsLoadingSkeleton viewMode={viewMode} count={pageSize} gridStyle={gridStyle} />
        ) : isError ? (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            <p>加载失败：{error?.message || "未知错误"}</p>
            <Button variant="outline" size="sm" className="mt-3" disabled={isFetching} onClick={() => void refetch()}>{isFetching ? "重试中…" : "重试"}</Button>
          </div>
        ) : resources.length === 0 ? (
          <div className="surface border-dashed py-16 text-center text-sm text-muted-foreground">
            没有匹配的资源
          </div>
        ) : (
          viewMode === "list" ? <ResourceListView
            resources={resources}
            selectedIds={selectedIds}
            allPageSelected={allPageSelected}
            somePageSelected={somePageSelected}
            onToggle={toggleSelect}
            onTogglePage={togglePage}
            onOpen={handleOpenDetail}
            onPreview={handlePreview}
            onDownload={(r) => handleDownload(r, r.current)}
            onEdit={handleEdit}
            onDelete={handleDelete}
          /> : <div className="grid content-start" style={gridStyle}>
            {resources.map((r) => (
              <ResourceCard
                key={r.id}
                resource={r}
                onOpen={handleOpenDetail}
                onEdit={handleEdit}
                onDownload={(x) => handleDownload(x, x.current)}
                onDelete={handleDelete}
              />
            ))}
          </div>
        )}
      </div>

      {/* 预留分页条高度，避免首批数据返回后改变容器尺寸、再次请求。 */}
      <ListFooter
        page={page}
        pageSize={pageSize}
        total={queryReady && !isError ? total : 0}
        onPageChange={setPage}
        loading={isLoading}
        reserve
      />

      <Dialog open={dialogLoading != null} onOpenChange={(open) => { if (!open) cancelDialogLoading(); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{dialogLoading}</DialogTitle>
            <DialogDescription>正在加载，请稍候。</DialogDescription>
          </DialogHeader>
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden="true" />
          <DialogFooter><Button variant="outline" onClick={cancelDialogLoading}>取消</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      {dialogComponents.Edit && editOpen && <dialogComponents.Edit
        open={editOpen}
        onOpenChange={(open) => {
          setEditOpen(open);
          if (!open) setEditResource(null);
        }}
        resource={editResource}
        tagSuggestions={tags}
        subjectSuggestions={subjects}
      />}

      {dialogComponents.Delete && deletionResource && <dialogComponents.Delete
        open={deletionResource != null}
        onOpenChange={(open) => {
          if (!open) setDeletionResource(null);
        }}
        resourceIds={deletionResource ? [deletionResource.id] : []}
        name={deletionResource?.name}
        versionCount={deletionResource?.versions?.length ?? 1}
        onSuccess={clearSelection}
      />}

      {dialogComponents.Download && downloadCtx && <dialogComponents.Download
        open={downloadCtx != null}
        onOpenChange={(open) => {
          if (!open) setDownloadCtx(null);
        }}
        resource={downloadCtx?.resource ?? null}
        version={downloadCtx?.version ?? null}
      />}

      {dialogComponents.Preview && previewResource && <dialogComponents.Preview
        open={previewResource != null}
        onOpenChange={(open) => {
          if (!open) setPreviewResource(null);
        }}
        resource={previewResource}
      />}

      {dialogComponents.BatchEdit && batchEditOpen && <dialogComponents.BatchEdit
        open={batchEditOpen}
        onOpenChange={setBatchEditOpen}
        resourceIds={[...selectedIds]}
        resources={[...selectedIds].map((id) => resourceCacheRef.current.get(id)).filter((r): r is Resource => !!r)}
        onSuccess={() => {
          clearSelection();
          queryClient.invalidateQueries({ queryKey: ["resources"] });
        }}
      />}
      {dialogComponents.BatchTagging && batchTaggingOpen && <dialogComponents.BatchTagging
        open={batchTaggingOpen}
        onOpenChange={setBatchTaggingOpen}
        resourceIds={[...selectedIds]}
        resources={[...selectedIds].map((id) => resourceCacheRef.current.get(id)).filter((r): r is Resource => !!r)}
        onComplete={() => {
          clearSelection();
          void queryClient.invalidateQueries({ queryKey: ["resources"] });
        }}
      />}
      {dialogComponents.BatchDownload && batchDownloadOpen && <dialogComponents.BatchDownload
        open={batchDownloadOpen}
        onOpenChange={setBatchDownloadOpen}
        resourceIds={batchDownloadIds}
        resourceHints={batchDownloadHints}
      />}
      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>确认批量删除</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">确定删除选中的 {selectedIds.size} 项素材吗？此操作不可撤销。</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteOpen(false)} disabled={deleting}>取消</Button>
            <Button variant="destructive" onClick={deleteSelected} disabled={deleting || !allManageable}>{deleting && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}确认删除</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  );
}
