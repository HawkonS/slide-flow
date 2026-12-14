import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, GitMerge, Loader2 } from "lucide-react";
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
import { api, mergeResource } from "@/lib/api";
import type { Resource } from "@/lib/types";
import { ResourcePicker } from "@/components/show/ResourcePicker";

interface ResourceMergeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: Resource | null;
  onSuccess?: (resource: Resource) => void;
}

export function ResourceMergeDialog({ open, onOpenChange, target, onSuccess }: ResourceMergeDialogProps) {
  const queryClient = useQueryClient();
  const [sourceId, setSourceId] = React.useState<number | null>(null);
  const [confirmed, setConfirmed] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setSourceId(null);
    setConfirmed(false);
  }, [open, target?.id]);

  const { data: sourceData } = useQuery({
    queryKey: ["resource", sourceId, "merge-source"],
    queryFn: () => api<{ resource: Resource }>(`/api/resources/${sourceId}`),
    enabled: open && sourceId !== null,
    staleTime: 15_000,
  });
  const source = sourceData?.resource ?? null;
  const versionCount = source?.version_count ?? source?.versions?.length ?? 1;

  const mutation = useMutation({
    mutationFn: async () => {
      if (!target || sourceId === null) throw new Error("未选择来源素材");
      return mergeResource(target.id, {
        source_resource_id: sourceId,
        confirm_source_deletion: true,
      });
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["resources"] });
      queryClient.invalidateQueries({ queryKey: ["resource-detail"] });
      queryClient.invalidateQueries({ queryKey: ["resource"] });
      queryClient.invalidateQueries({ queryKey: ["shows"] });
      queryClient.invalidateQueries({ queryKey: ["show-detail"] });
      queryClient.invalidateQueries({ queryKey: ["home", "pins"] });
      const merged = result.merge;
      toast.success(
        `已把《${merged.source_name}》的 ${merged.source_version_count} 个版本并入当前素材，来源素材已移除`,
      );
      onOpenChange(false);
      onSuccess?.(result.resource);
    },
    onError: (error: Error) => toast.error(error.message || "合并素材失败"),
  });

  const handleSourceChange = (ids: number[]) => {
    const next = ids[0] ?? null;
    if (next !== null && next === target?.id) {
      toast.error("不能把素材合并到自身");
      return;
    }
    setSourceId(next);
    setConfirmed(false);
  };

  const close = (nextOpen: boolean) => {
    if (!mutation.isPending) onOpenChange(nextOpen);
  };

  if (!target) return null;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="flex max-h-[min(860px,92vh)] max-w-3xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b px-6 py-4">
          <DialogTitle className="flex items-center gap-2 text-base">
            <GitMerge className="h-5 w-5 text-primary" />
            覆盖迭代
          </DialogTitle>
          <DialogDescription>
            选择另一个单页素材，把它的全部版本并入当前素材。当前素材的名称、权限、标签和已有版本保持不变；来源素材会从素材库移除。
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-4">
          <div className="rounded-lg border bg-muted/30 px-3 py-2 text-sm">
            <span className="text-muted-foreground">当前素材：</span>
            <span className="font-medium">{target.name}</span>
            <span className="ml-2 text-xs text-muted-foreground">v{target.current_version} · {target.version_count ?? target.versions?.length ?? 1} 个版本</span>
          </div>

          <section className="flex min-h-0 flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">1. 选择来源素材</h3>
              <span className="text-xs text-muted-foreground">仅列出你有管理权限的素材；合并后来源素材会消失</span>
            </div>
            <div className="h-[360px] min-h-[280px] overflow-hidden rounded-lg border">
              <ResourcePicker
                value={sourceId !== null ? [sourceId] : []}
                onChange={handleSourceChange}
                showSelectedSidebar={false}
                showDensitySwitch={false}
                sortable={false}
                singleSelect
                defaultPermission="managed"
                className="h-full"
              />
            </div>
          </section>

          {source && (
            <section className="rounded-lg border border-amber-300 bg-amber-50/70 p-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950/20 dark:text-amber-100">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="space-y-1">
                  <p className="flex flex-wrap items-center gap-2 font-medium">
                    《{source.name}》
                    <Badge variant="outline" className="h-5 border-amber-400 px-1.5 text-[10px] text-amber-800">
                      {versionCount} 个版本
                    </Badge>
                  </p>
                  <p className="text-xs leading-5">
                    来源素材的全部版本会追加到当前素材，来源的最新版本成为当前素材的当前版本；来源素材随后从素材库移除。
                  </p>
                  <p className="text-xs leading-5">
                    引用来源素材的放映页面会改为引用当前素材，来源的分享链接会改为指向当前素材，置顶会转移到当前素材。
                  </p>
                  <p className="text-xs leading-5">
                    如果某个放映同时包含这两个素材，合并会被阻止；请先在放映中移除其中一页。
                  </p>
                </div>
              </div>
            </section>
          )}

          <label className="flex items-start gap-2 rounded-md border bg-background px-3 py-2 text-xs">
            <Checkbox
              checked={confirmed}
              onCheckedChange={(value) => setConfirmed(value === true)}
              disabled={!source || mutation.isPending}
              className="mt-0.5"
            />
            <span>我确认把来源素材的全部版本并入当前素材，并删除来源素材；此操作不能恢复。</span>
          </label>
        </div>

        <DialogFooter className="shrink-0 border-t px-6 py-3">
          <Button variant="outline" onClick={() => close(false)} disabled={mutation.isPending}>取消</Button>
          <Button
            variant="destructive"
            disabled={!source || !confirmed || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            确认合并并删除来源素材
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
