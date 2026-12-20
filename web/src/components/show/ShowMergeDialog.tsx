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
import { api, mergeShow } from "@/lib/api";
import { saveShowMergeImportContext } from "@/lib/show-merge-import";
import type { Show } from "@/lib/types";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 12;

interface ShowMergeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: Show | null;
  onSuccess?: (show: Show) => void;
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

export function ShowMergeDialog({ open, onOpenChange, target, onSuccess }: ShowMergeDialogProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [search, setSearch] = React.useState("");
  const [debouncedSearch, setDebouncedSearch] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [selected, setSelected] = React.useState<Show | null>(null);
  const [name, setName] = React.useState("");
  const [changeNote, setChangeNote] = React.useState("");
  const [confirmed, setConfirmed] = React.useState(false);
  const [sourceMode, setSourceMode] = React.useState<"existing" | "upload">("existing");

  React.useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  React.useEffect(() => {
    setPage(1);
  }, [debouncedSearch]);

  React.useEffect(() => {
    if (!open || !target) return;
    setSearch("");
    setDebouncedSearch("");
    setPage(1);
    setSelected(null);
    setName(target.name);
    setChangeNote("");
    setConfirmed(false);
    setSourceMode("existing");
  }, [open, target?.id, target?.name]);

  const { data, isLoading } = useQuery({
    queryKey: ["shows", "merge-candidates", debouncedSearch, page, target?.id],
    queryFn: () => api<{ items: Show[]; total: number; page: number; page_size: number }>("/api/shows", {
      params: {
        page,
        page_size: PAGE_SIZE,
        search: debouncedSearch || undefined,
        permission: "managed",
        sort: "updated_desc",
      },
    }),
    enabled: open && !!target,
    staleTime: 10_000,
  });

  const candidates = React.useMemo(
    () => (data?.items ?? []).filter(
      (show) => show.id !== target?.id
        && (!target?.series_id || show.series_id !== target.series_id),
    ),
    [data?.items, target?.id, target?.series_id],
  );
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE));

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

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="flex max-h-[min(900px,92vh)] max-w-4xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b px-6 py-4">
          <DialogTitle className="flex items-center gap-2 text-base">
            <GitMerge className="h-5 w-5 text-primary" />
            合并放映素材
          </DialogTitle>
          <DialogDescription>
            选一份已有放映合并过来，或上传新内容替换为当前放映的下一版本。只有合并已有放映才会删除来源；当前放映的名称、权限和标签保持不变。
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-4">
          <div className="rounded-lg border bg-muted/30 px-3 py-2 text-sm">
            <span className="text-muted-foreground">目标放映：</span>
            <span className="font-medium">{target.name}</span>
            <span className="ml-2 text-xs text-muted-foreground">v{target.version_no} · {target.resources.length} 页</span>
          </div>

          <section className="flex min-h-0 flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">1. 选择内容来源</h3>
            </div>
            <div role="group" aria-label="合并来源" className="grid gap-2 sm:grid-cols-2">
              <button
                type="button"
                aria-pressed={sourceMode === "existing"}
                onClick={() => setSourceMode("existing")}
                disabled={mutation.isPending}
                className={cn(
                  "rounded-lg border px-3 py-2.5 text-left transition",
                  sourceMode === "existing" ? "border-primary/40 bg-primary/5" : "hover:bg-muted/50",
                )}
              >
                <span className="block text-sm font-medium">从已有放映选择</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">合并后删除来源放映</span>
              </button>
              <button
                type="button"
                aria-pressed={sourceMode === "upload"}
                onClick={() => setSourceMode("upload")}
                disabled={mutation.isPending}
                className={cn(
                  "rounded-lg border px-3 py-2.5 text-left transition",
                  sourceMode === "upload" ? "border-primary/40 bg-primary/5" : "hover:bg-muted/50",
                )}
              >
                <span className="flex items-center gap-1.5 text-sm font-medium"><UploadCloud className="h-3.5 w-3.5" />上传新内容</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">发布目标的新版本，不删除其他放映</span>
              </button>
            </div>
            {sourceMode === "existing" && <>
              <p className="text-xs text-muted-foreground">仅列出你有管理权限、且不属于当前版本系列的放映</p>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  aria-label="搜索来源放映"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索放映名称或主体"
                  className="h-9 pl-8"
                />
              </div>
            <div className="min-h-[220px] overflow-hidden rounded-lg border">
              {isLoading ? (
                <div className="flex h-[220px] items-center justify-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />加载放映素材…
                </div>
              ) : candidates.length === 0 ? (
                <div className="flex h-[220px] flex-col items-center justify-center gap-1 text-sm text-muted-foreground">
                  <p>没有可合并的放映素材</p>
                  <p className="text-xs">换一个搜索词，或确认来源放映有管理权限且不属于当前系列</p>
                </div>
              ) : (
                <ul className="max-h-[300px] divide-y overflow-y-auto">
                  {candidates.map((candidate) => {
                    const preview = firstPreview(candidate);
                    const active = selected?.id === candidate.id;
                    return (
                      <li key={candidate.id}>
                        <button
                          type="button"
                          onClick={() => selectSource(candidate)}
                          aria-pressed={active}
                          className={cn(
                            "flex w-full items-center gap-3 px-3 py-2.5 text-left transition",
                            active ? "bg-primary/5" : "hover:bg-muted/60",
                          )}
                        >
                          <div className="h-14 w-24 shrink-0 overflow-hidden rounded border bg-muted">
                            {preview ? (
                              <img src={preview} alt={candidate.name} loading="lazy" className="h-full w-full object-contain" />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center text-[10px] text-muted-foreground">无预览</div>
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{candidate.name}</p>
                            <p className="mt-0.5 truncate text-xs text-muted-foreground">
                              v{candidate.version_no} · {pageCount(candidate)} 页
                              {candidate.owner?.name || candidate.owner?.username
                                ? ` · ${candidate.owner.name || candidate.owner.username}`
                                : ""}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            {candidate.is_standard && <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">标准</Badge>}
                            {active && (
                              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary text-primary-foreground">
                                <Check className="h-3.5 w-3.5" strokeWidth={3} />
                              </span>
                            )}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            {totalPages > 1 && (
              <div className="flex items-center justify-end gap-2">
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
            </>}
            {sourceMode === "upload" && (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-4 text-sm text-emerald-950 dark:border-emerald-900 dark:bg-emerald-950/20 dark:text-emerald-100">
                <p className="font-medium">给《{target.name}》上传新内容并发布 v{target.version_no + 1}</p>
                <p className="mt-1 text-xs leading-5">
                  在新页面里上传 PPT 或重新选择单页素材。目标放映的当前版本和旧版本都会保留，也不会删除任何其他放映或来源。
                </p>
                <p className="mt-2 text-xs leading-5">
                  上传的文件会按正常流程完成字体检测、渲染和重复检查；在确认导入时，这批页面会自动组成放映并发布为目标放映的下一个版本。目标原有页面不会从放映中删除；若查重时选择“覆盖已有素材”，会同步更新引用该页面的现有版本，请确认后再选。
                </p>
              </div>
            )}
          </section>

          {sourceMode === "existing" && selected && (
            <section className="space-y-3 rounded-lg border border-amber-300 bg-amber-50/70 p-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950/20 dark:text-amber-100">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="space-y-1">
                  <p className="font-medium">来源《{selected.name}》将被删除</p>
                  <p className="text-xs leading-5">
                    来源的 {selected.version_count ?? 1} 个版本、{pageCount(selected)} 页页面组合
                    {activeShareCount > 0 ? `、${activeShareCount} 个有效分享链接` : ""}会被删除，且不能恢复。
                    来源页面的单页素材本身不会被删除。
                  </p>
                  <p className="text-xs leading-5">当前放映的旧版本和旧分享链接不受影响。</p>
                  {selected.is_standard && <p className="text-xs font-medium">来源是标准放映，合并后该标准放映将消失。</p>}
                </div>
              </div>
            </section>
          )}

          <section className="grid gap-3 sm:grid-cols-2">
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
          </section>

          {sourceMode === "existing" && <label className="flex items-start gap-2 rounded-md border bg-background px-3 py-2 text-xs">
            <Checkbox
              checked={confirmed}
              onCheckedChange={(value) => setConfirmed(value === true)}
              disabled={sourceMode !== "existing" || !selected || mutation.isPending}
              className="mt-0.5"
            />
            <span>
              我确认删除来源放映及其全部版本、分享链接和置顶记录，并理解此操作不能恢复。
            </span>
          </label>}
        </div>

        <DialogFooter className="shrink-0 border-t px-6 py-3">
          <Button variant="outline" onClick={() => close(false)} disabled={mutation.isPending}>取消</Button>
          {sourceMode === "existing" ? (
            <Button variant="destructive" disabled={!canSubmit} onClick={() => mutation.mutate()}>
              {mutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              确认合并并删除来源放映
            </Button>
          ) : (
            <Button onClick={goUpload} disabled={!changeNote.trim()}>
              <ArrowRight className="h-4 w-4" />
              下一步：填写版本信息
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
