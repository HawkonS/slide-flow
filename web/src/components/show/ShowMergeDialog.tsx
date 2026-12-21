import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  GitMerge,
  Loader2,
  Search,
  UploadCloud,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FilterChip, SortFilterChip, type ChipOption } from "@/components/resource/filter-chips";
import { useMetadataTagOptions } from "@/components/resource/MetadataTagSelect";
import { api, mergeShow } from "@/lib/api";
import { DEFAULT_SORT_KEY, type SortKey } from "@/lib/constants";
import { saveShowMergeImportContext } from "@/lib/show-merge-import";
import type { Show } from "@/lib/types";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 12;

interface ShowMergeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: Show | null;
  onSuccess?: (show: Show) => void;
  initialSource?: "existing" | "upload";
  /** 内嵌到版本迭代页的内容区，不渲染 Dialog。 */
  embedded?: boolean;
  initialDraft?: { name?: string; changeNote?: string } | null;
  onDraftChange?: (draft: { name: string; changeNote: string }) => void;
}

interface ShowShareLinkSummary {
  expires_at: string;
  revoked_at: string | null;
}

function pageCount(show: Show) {
  return show.all_resource_ids?.length ?? show.resources.length;
}

function firstPreview(show: Show) {
  const first = show.resources.find((resource) => resource.accessible);
  return first && first.accessible ? first.preview_url : null;
}

export function ShowMergeDialog({
  open, onOpenChange, target, onSuccess, initialSource = "existing", embedded = false,
  initialDraft, onDraftChange,
}: ShowMergeDialogProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [search, setSearch] = React.useState("");
  const [debouncedSearch, setDebouncedSearch] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [selected, setSelected] = React.useState<Show | null>(null);
  const initialDraftRef = React.useRef(initialDraft);
  const onDraftChangeRef = React.useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const draftReadyRef = React.useRef(false);
  const [name, setName] = React.useState(() => initialDraft?.name ?? target?.name ?? "");
  const [changeNote, setChangeNote] = React.useState(() => initialDraft?.changeNote ?? "");
  const [confirmed, setConfirmed] = React.useState(false);
  const [status, setStatus] = React.useState("all");
  const [subject, setSubject] = React.useState("all");
  const [sort, setSort] = React.useState<SortKey>(DEFAULT_SORT_KEY);
  const { options: statusTags } = useMetadataTagOptions("status");
  const statusOptions = React.useMemo<ChipOption[]>(
    () => [{ value: "all", label: "全部" }, ...statusTags],
    [statusTags],
  );
  const sourceMode = initialSource;

  React.useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  React.useEffect(() => {
    setPage(1);
  }, [debouncedSearch, status, subject, sort]);

  React.useEffect(() => {
    if (!open || !target) return;
    setSearch("");
    setDebouncedSearch("");
    setPage(1);
    setSelected(null);
    setName(initialDraftRef.current?.name ?? target.name);
    setChangeNote(initialDraftRef.current?.changeNote ?? "");
    setConfirmed(false);
    setStatus("all");
    setSubject("all");
    setSort(DEFAULT_SORT_KEY);
  }, [open, target?.id, target?.name]);

  React.useEffect(() => {
    if (!open) return;
    if (!draftReadyRef.current) {
      draftReadyRef.current = true;
      return;
    }
    onDraftChangeRef.current?.({ name, changeNote });
  }, [name, changeNote, open]);

  const { data, isLoading } = useQuery({
    queryKey: ["shows", "merge-candidates", debouncedSearch, page, target?.id, status, subject, sort],
    queryFn: () => api<{ items: Show[]; total: number; page: number; page_size: number; all_subjects?: string[] }>("/api/shows", {
      params: {
        page,
        page_size: PAGE_SIZE,
        search: debouncedSearch || undefined,
        permission: "managed",
        exclude_id: target?.id,
        exclude_series_id: target?.series_id || undefined,
        status: status === "all" ? undefined : status,
        subject: subject === "all" ? undefined : subject,
        sort,
      },
    }),
    enabled: open && !!target,
    staleTime: 10_000,
  });

  const candidates = React.useMemo(
    () => (data?.items ?? []).filter((show) => show.id !== target?.id),
    [data?.items, target?.id],
  );
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE));
  const subjectOptions = React.useMemo<ChipOption[]>(
    () => [{ value: "all", label: "全部" }, ...(data?.all_subjects ?? []).map((item) => ({ value: item, label: item }))],
    [data?.all_subjects],
  );
  const filtersDirty = search.trim() !== "" || status !== "all" || subject !== "all" || sort !== DEFAULT_SORT_KEY;
  const resetFilters = () => {
    setSearch("");
    setDebouncedSearch("");
    setStatus("all");
    setSubject("all");
    setSort(DEFAULT_SORT_KEY);
  };

  const { data: shareData } = useQuery({
    queryKey: ["show", selected?.id, "share-links"],
    queryFn: () => api<{ items: ShowShareLinkSummary[] }>(`/api/shows/${selected?.id}/share-links`),
    enabled: open && !!selected,
    staleTime: 0,
  });
  const activeShareCount = (shareData?.items ?? []).filter(
    (item) => !item.revoked_at && new Date(item.expires_at).getTime() > Date.now(),
  ).length;

  const mutation = useMutation({
    mutationFn: async () => {
      if (!target || !selected) throw new Error("未选择来源放映");
      if (!changeNote.trim()) throw new Error("请填写变更说明");
      return mergeShow(target.id, {
        source_show_id: selected.id,
        name: name.trim() || undefined,
        change_note: changeNote.trim(),
        confirm_source_deletion: true,
      });
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["shows"] });
      queryClient.invalidateQueries({ queryKey: ["show-detail"] });
      queryClient.invalidateQueries({ queryKey: ["home", "pins"] });
      queryClient.invalidateQueries({ queryKey: ["home", "stats"] });
      if (selected) queryClient.invalidateQueries({ queryKey: ["show", selected.id, "share-links"] });
      const merged = result.merge;
      const shareHint = merged.source_active_share_count > 0
        ? `；来源的 ${merged.source_active_share_count} 个有效分享链接已失效`
        : "";
      toast.success(
        `已合并《${merged.source_name}》v${merged.source_version_no}，当前放映已发布 v${merged.new_version_no}${shareHint}`,
      );
      onOpenChange(false);
      onSuccess?.(result.show);
    },
    onError: (error: Error) => toast.error(error.message || "合并放映失败"),
  });

  const canSubmit = sourceMode === "existing"
    && !!selected && !!changeNote.trim() && confirmed && !mutation.isPending;

  const goUpload = () => {
    if (!target) return;
    if (!changeNote.trim()) {
      toast.error("请填写变更说明");
      return;
    }
    if (!saveShowMergeImportContext({
      targetId: target.id,
      targetName: target.name,
      expectedLatestVersionNo: target.version_no,
      versionName: name.trim() || target.name,
      changeNote: changeNote.trim(),
    })) {
      toast.error("无法保存本次合并信息，请检查浏览器存储后重试");
      return;
    }
    onOpenChange(false);
    navigate(`/resources/import?merge_target=${target.id}`);
  };

  const selectSource = (show: Show) => {
    setSelected(show);
    setChangeNote(`合并《${show.name}》v${show.version_no}`);
    setConfirmed(false);
  };

  const close = (nextOpen: boolean) => {
    if (!mutation.isPending) onOpenChange(nextOpen);
  };

  if (!target) return null;

  const mergeTitle = sourceMode === "existing" ? "从已有放映选择" : "上传新文件";
  const mergeDescription = sourceMode === "existing"
    ? "选择另一份放映的最新版本，把它作为当前放映的下一版本。只有合并已有放映会删除来源；当前放映的名称、权限和标签保持不变。"
    : "上传一份新 PPT，经过单页素材导入流程后自动发布为当前放映的下一版本。当前放映、旧版本和其他放映都会保留。";

  const content = (
    <>
        {!embedded && (
          <DialogHeader className="shrink-0 border-b px-6 py-4">
            <DialogTitle className="flex items-center gap-2 text-base">
              <GitMerge className="h-5 w-5 text-primary" />
              {mergeTitle}
            </DialogTitle>
            <DialogDescription>{mergeDescription}</DialogDescription>
          </DialogHeader>
        )}

        {sourceMode === "existing" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-5 py-2 sm:px-6">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  aria-label="搜索来源放映"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索名称或主体"
                  className="h-8 w-56 pl-8 text-xs"
                />
              </div>
              <FilterChip
                label="状态"
                options={statusOptions}
                value={status}
                onChange={setStatus}
                baseValue="all"
                compact
              />
              <FilterChip
                label="主体"
                options={subjectOptions}
                value={subject}
                onChange={setSubject}
                baseValue="all"
                compact
              />
              <SortFilterChip value={sort} onChange={setSort} baseValue={DEFAULT_SORT_KEY} compact />
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs"
                disabled={!filtersDirty}
                onClick={resetFilters}
              >
                恢复默认
              </Button>
              <span className="ml-auto text-xs text-muted-foreground">
                共 {data?.total ?? candidates.length} 份来源
              </span>
            </div>

            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">
              {isLoading ? (
                <div className="flex h-[260px] items-center justify-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />加载放映素材…
                </div>
              ) : candidates.length === 0 ? (
                <div className="flex h-[260px] flex-col items-center justify-center gap-1 rounded-lg border border-dashed text-sm text-muted-foreground">
                  <p>没有可合并的放映素材</p>
                  <p className="text-xs">换一个搜索或筛选条件，或确认来源放映有管理权限且不属于当前系列</p>
                </div>
              ) : (
                <div role="group" aria-label="来源放映" className="grid grid-cols-[repeat(auto-fill,minmax(min(260px,100%),1fr))] gap-3">
                  {candidates.map((candidate) => {
                    const preview = firstPreview(candidate);
                    const active = selected?.id === candidate.id;
                    return (
                      <button
                        key={candidate.id}
                        type="button"
                        onClick={() => selectSource(candidate)}
                        aria-pressed={active}
                        className={cn(
                          "group overflow-hidden rounded-lg border bg-background text-left transition hover:shadow-sm",
                          active ? "border-primary/50 ring-2 ring-primary/15" : "hover:border-foreground/20",
                        )}
                      >
                        <div className="relative aspect-video overflow-hidden border-b bg-muted">
                          {preview ? (
                            <img src={preview} alt={candidate.name} loading="lazy" className="h-full w-full object-contain" />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">无预览</div>
                          )}
                          {candidate.is_standard && <Badge variant="secondary" className="absolute left-2 top-2 h-5 px-1.5 text-[10px]">标准</Badge>}
                          {active && (
                            <span className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm">
                              <Check className="h-3.5 w-3.5" strokeWidth={3} />
                            </span>
                          )}
                        </div>
                        <div className="min-w-0 p-3">
                          <p className="truncate text-sm font-medium">{candidate.name}</p>
                          <p className="mt-1 truncate text-xs text-muted-foreground">
                            v{candidate.version_no} · {pageCount(candidate)} 页
                            {candidate.owner?.name || candidate.owner?.username
                              ? ` · ${candidate.owner.name || candidate.owner.username}`
                              : ""}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {totalPages > 1 && (
              <div className="flex shrink-0 items-center justify-end gap-2 px-5 pb-3 sm:px-6">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={page <= 1 || isLoading}
                  onClick={() => setPage((value) => Math.max(1, value - 1))}
                >
                  <ChevronLeft className="mr-1 h-3.5 w-3.5" />上一页
                </Button>
                <span className="text-xs tabular-nums text-muted-foreground">第 {page} / {totalPages} 页</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={page >= totalPages || isLoading}
                  onClick={() => setPage((value) => Math.min(totalPages, value + 1))}
                >
                  下一页<ChevronRight className="ml-1 h-3.5 w-3.5" />
                </Button>
              </div>
            )}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-5 py-6 sm:px-6">
              <button
                type="button"
                onClick={() => {
                  if (!changeNote.trim()) {
                    toast.error("请先在右侧填写变更说明");
                    return;
                  }
                  goUpload();
                }}
                className="group flex min-h-[360px] w-full max-w-2xl flex-col items-center justify-center rounded-xl border border-dashed bg-muted/20 px-6 py-10 text-center transition hover:border-primary/40 hover:bg-muted/30"
              >
                <span className="flex h-14 w-14 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm transition group-hover:border-primary/30 group-hover:text-primary">
                  <UploadCloud className="h-6 w-6" />
                </span>
                <span className="mt-5 text-base font-semibold text-foreground">上传新的 PPT 文件</span>
                <span className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
                  点击进入单页素材导入，选择文件后完成字体检测、渲染和重复检查，确认导入时自动发布为《{target.name}》的下一版本 v{target.version_no + 1}。
                </span>
                <span className="mt-5 flex items-center gap-1 text-xs font-medium text-primary">
                  进入上传页面 <ArrowRight className="h-3.5 w-3.5 transition group-hover:translate-x-0.5" />
                </span>
              </button>
            </div>

            <aside className="flex w-full shrink-0 flex-col gap-4 overflow-y-auto border-t bg-muted/15 px-5 py-4 lg:w-[360px] lg:border-l lg:border-t-0">
              <div className="rounded-lg border bg-background px-3 py-3 text-xs leading-5 text-muted-foreground">
                <p className="font-medium text-foreground">将保留当前版本和旧版本</p>
                <p className="mt-1">不会删除其他放映或来源。若查重时选择“覆盖已有素材”，会同步更新引用该页面的现有版本。</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="show-merge-name">新版本名称 <span className="text-xs font-normal text-muted-foreground">（选填）</span></Label>
                <Input
                  id="show-merge-name"
                  maxLength={200}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={target.name}
                />
                <p className="text-xs text-muted-foreground">留空则继承当前放映名称</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="show-merge-note">变更说明 <span className="text-destructive" aria-hidden="true">*</span></Label>
                <Input
                  id="show-merge-note"
                  maxLength={5000}
                  value={changeNote}
                  onChange={(event) => setChangeNote(event.target.value)}
                  placeholder="说明本次上传替换的内容"
                />
              </div>
            </aside>
          </div>
        )}

        <footer className="flex shrink-0 items-center justify-between gap-2 border-t px-6 py-3">
          {sourceMode === "existing" ? (
            <>
              <span className="text-xs text-muted-foreground">点击一份来源放映，确认后引入为下一版本</span>
              <Button variant="outline" onClick={() => close(false)} disabled={mutation.isPending}>取消</Button>
            </>
          ) : (
            <div className="ml-auto flex items-center gap-2">
              <Button variant="outline" onClick={() => close(false)} disabled={mutation.isPending}>取消</Button>
            <Button onClick={goUpload} disabled={!changeNote.trim()}>
              <ArrowRight className="h-4 w-4" />
              下一步：上传文件
            </Button>
            </div>
          )}
        </footer>

        <Dialog
          open={sourceMode === "existing" && selected !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !mutation.isPending) {
              setSelected(null);
              setConfirmed(false);
            }
          }}
        >
          <DialogContent className="max-w-2xl">
            {selected && (
              <>
                <DialogHeader>
                  <DialogTitle>确认引入《{selected.name}》</DialogTitle>
                  <DialogDescription>
                    将把来源的最新版 v{selected.version_no} 作为《{target.name}》的下一版本。请核对删除范围并填写版本信息。
                  </DialogDescription>
                </DialogHeader>
                <section className="space-y-2 rounded-lg border border-amber-300 bg-amber-50/70 px-4 py-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950/20 dark:text-amber-100">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <div className="space-y-1">
                      <p className="font-medium">来源《{selected.name}》将被删除</p>
                      <p className="text-xs leading-5">
                        来源的 {selected.version_count ?? 1} 个版本、{pageCount(selected)} 页页面组合
                        {activeShareCount > 0 ? `、${activeShareCount} 个有效分享链接` : ""}会被删除，且不能恢复。
                        来源页面的单页素材本身不会被删除；当前放映的旧版本和旧分享链接不受影响。
                      </p>
                      {selected.is_standard && <p className="text-xs font-medium">来源是标准放映，合并后该标准放映将消失。</p>}
                    </div>
                  </div>
                </section>
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="show-merge-name">新版本名称 <span className="text-xs font-normal text-muted-foreground">（选填）</span></Label>
                    <Input
                      id="show-merge-name"
                      maxLength={200}
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      placeholder={target.name}
                    />
                    <p className="text-xs text-muted-foreground">留空则继承当前放映名称</p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="show-merge-note">变更说明 <span className="text-destructive" aria-hidden="true">*</span></Label>
                    <Input
                      id="show-merge-note"
                      maxLength={5000}
                      value={changeNote}
                      onChange={(event) => setChangeNote(event.target.value)}
                      placeholder="说明本次合并的来源和影响"
                    />
                  </div>
                </div>
                <label className="flex items-start gap-2 rounded-md border px-3 py-2.5 text-xs">
                  <Checkbox
                    checked={confirmed}
                    onCheckedChange={(value) => setConfirmed(value === true)}
                    disabled={mutation.isPending}
                    className="mt-0.5"
                  />
                  <span>我确认删除来源放映及其全部版本、分享链接和置顶记录，并理解此操作不能恢复。</span>
                </label>
                <DialogFooter className="gap-2">
                  <Button
                    variant="outline"
                    disabled={mutation.isPending}
                    onClick={() => {
                      setSelected(null);
                      setConfirmed(false);
                    }}
                  >
                    取消
                  </Button>
                  <Button variant="destructive" disabled={!canSubmit} onClick={() => mutation.mutate()}>
                    {mutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                    确认合并并删除来源放映
                  </Button>
                </DialogFooter>
              </>
            )}
          </DialogContent>
        </Dialog>
    </>
  );

  if (embedded) {
    return <div className="flex min-h-0 flex-1 flex-col">{content}</div>;
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="flex max-h-[min(900px,92vh)] max-w-4xl flex-col gap-0 overflow-hidden p-0">
        {content}
      </DialogContent>
    </Dialog>
  );
}
