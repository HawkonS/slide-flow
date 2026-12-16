import * as React from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, FileText, Files } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { DownloadProgressState } from "@/components/common/DownloadProgress";
import { api } from "@/lib/api";
import { downloadWithProgress, PngDownloadResolution, ResourceDownloadFormat } from "@/lib/fonts";
import { cn } from "@/lib/utils";
import { ResourceDownloadFormatOptions } from "./ResourceDownloadFormatOptions";

export interface ResourceBulkDownloadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resourceIds: number[];
  /** 列表页已知的名称；摘要接口暂不可用时仍能显示当前页素材名称。 */
  resourceHints?: Record<number, { name: string; version_no: number }>;
}

type BulkDownloadMode = "merged" | "separate";

interface BulkResourceSummary {
  id: number;
  name: string;
  version_no: number;
}

function hintSummaries(
  hints: Record<number, { name: string; version_no: number }> | undefined,
): BulkResourceSummary[] {
  return Object.entries(hints ?? {}).map(([id, hint]) => ({
    id: Number(id),
    name: hint.name,
    version_no: hint.version_no,
  }));
}

function initialProgressLabel(mode: BulkDownloadMode, format: ResourceDownloadFormat): string {
  if (mode === "merged") {
    if (format === "pptx-embedded") return "正在合并页面并嵌入字体…";
    if (format === "zip") return "正在合并并整理字体…";
    return "正在合并所选页面…";
  }
  if (format === "pptx-embedded") return "正在嵌入字体并打包…";
  if (format === "zip") return "正在整理字体并打包…";
  if (format === "png") return "正在处理预览图并打包…";
  return "正在打包…";
}

function fallbackDownloadName(mode: BulkDownloadMode, format: ResourceDownloadFormat, count: number): string {
  if (mode === "merged") {
    if (format === "pptx") return `单页素材_合并_${count}项.pptx`;
    if (format === "pptx-embedded") return `单页素材_合并_${count}项_内嵌字体.pptx`;
    if (format === "zip") return `单页素材_合并_${count}项_含字体.zip`;
  }
  return `单页素材_${count}项.zip`;
}

export function ResourceBulkDownloadDialog({
  open,
  onOpenChange,
  resourceIds,
  resourceHints,
}: ResourceBulkDownloadDialogProps) {
  const [mode, setMode] = React.useState<BulkDownloadMode>("merged");
  const [resolution, setResolution] = React.useState<PngDownloadResolution>("4k");
  const [orderedIds, setOrderedIds] = React.useState<number[]>(() => [...resourceIds]);
  const [orderOpen, setOrderOpen] = React.useState(false);
  const [summaries, setSummaries] = React.useState<BulkResourceSummary[]>(() => hintSummaries(resourceHints));
  const [summaryLoading, setSummaryLoading] = React.useState(false);
  const [summaryFailed, setSummaryFailed] = React.useState(false);
  const [progress, setProgress] = React.useState<DownloadProgressState | null>(null);
  const [activeFormat, setActiveFormat] = React.useState<ResourceDownloadFormat | null>(null);
  const activeRequest = React.useRef<{ id: number; controller: AbortController } | null>(null);
  const requestSequence = React.useRef(0);

  React.useEffect(() => {
    if (open) {
      setMode("merged");
      setResolution("4k");
      setOrderedIds([...resourceIds]);
      setOrderOpen(false);
      setSummaries(hintSummaries(resourceHints));
      return;
    }
    const request = activeRequest.current;
    activeRequest.current = null;
    request?.controller.abort();
    setProgress(null);
    setActiveFormat(null);
  }, [open]);

  React.useEffect(() => () => {
    const request = activeRequest.current;
    activeRequest.current = null;
    request?.controller.abort();
  }, []);

  React.useEffect(() => {
    if (!open || !resourceIds.length) return;
    const controller = new AbortController();
    setSummaryLoading(true);
    setSummaryFailed(false);
    api<{ items: BulkResourceSummary[] }>("/api/resources/bulk-summary", {
      method: "POST",
      json: { resource_ids: resourceIds },
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) setSummaries(result.items);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSummaryFailed(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setSummaryLoading(false);
      });
    return () => controller.abort();
  }, [open]);

  const summaryById = React.useMemo(
    () => new Map(summaries.map((item) => [item.id, item])),
    [summaries],
  );
  const count = orderedIds.length;
  const orderChanged = orderedIds.some((id, index) => id !== resourceIds[index]);
  const missingSummary = orderedIds.some((id) => !summaryById.has(id));
  const orderPreview = orderedIds
    .slice(0, 3)
    .map((id) => summaryById.get(id)?.name ?? `素材 #${id}`)
    .join(" → ");

  const movePage = (index: number, offset: -1 | 1) => {
    setOrderedIds((current) => {
      const target = index + offset;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const runDownload = async (format: ResourceDownloadFormat) => {
    if (!count || activeRequest.current) return;
    const requestId = ++requestSequence.current;
    const controller = new AbortController();
    activeRequest.current = { id: requestId, controller };
    setActiveFormat(format);
    setProgress({ label: initialProgressLabel(mode, format), percent: null });
    try {
      await downloadWithProgress(
        "/api/resources/bulk-download",
        fallbackDownloadName(mode, format, count),
        (percent, bytes) => {
          if (activeRequest.current?.id !== requestId) return;
          setProgress(
            percent == null
              ? { label: `${Math.round(bytes / 1024)} KB`, percent: null }
              : { label: `${Math.round(percent)}%`, percent },
          );
        },
        undefined,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            resource_ids: orderedIds,
            mode,
            format,
            resolution,
          }),
          signal: controller.signal,
        },
      );
      if (activeRequest.current?.id !== requestId) return;
      activeRequest.current = null;
      setProgress(null);
      setActiveFormat(null);
      toast.success(`已${mode === "merged" ? "合并" : "打包"}下载 ${count} 项素材`);
      onOpenChange(false);
    } catch (err) {
      if (activeRequest.current?.id !== requestId) return;
      activeRequest.current = null;
      setProgress(null);
      setActiveFormat(null);
      toast.error((err as Error).message || "批量下载失败");
    }
  };

  const downloading = progress != null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(760px,calc(100vh-2rem))] max-w-lg flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b px-6 py-5">
          <DialogTitle>批量下载 {count} 项素材</DialogTitle>
          <DialogDescription>
            {mode === "merged"
              ? "按下方页序将所选素材的当前版本合并为一份 PPT。"
              : "每页保留独立文件并打包为一个 ZIP，适合归档和二次挑选。"}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
          <section className="grid gap-2 sm:grid-cols-2" aria-label="输出方式">
            <ModeOption
              active={mode === "merged"}
              disabled={downloading}
              icon={FileText}
              title="合并为一份 PPT"
              detail="推荐 · 直接放映、发送和编辑"
              onClick={() => setMode("merged")}
            />
            <ModeOption
              active={mode === "separate"}
              disabled={downloading}
              icon={Files}
              title="逐页单独文件（ZIP）"
              detail="保留每页独立 PPT / PNG"
              onClick={() => setMode("separate")}
            />
          </section>

          {mode === "merged" && (
            <section className="space-y-2" aria-label="合并页序">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="text-sm font-medium">合并页序（{count} 页）</h3>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {orderChanged ? "已自定义页序" : "默认页序"} · {orderPreview}
                    {count > 3 ? ` → 等 ${count} 页` : ""}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 shrink-0 gap-1 px-2 text-xs"
                  aria-expanded={orderOpen}
                  onClick={() => setOrderOpen((current) => !current)}
                >
                  {orderOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                  {orderOpen ? "收起页序" : "调整页序"}
                </Button>
              </div>
              {summaryLoading && (
                <p role="status" className="text-xs text-muted-foreground">正在加载素材名称…</p>
              )}
              {summaryFailed && missingSummary && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  未能加载素材名称，仍会按当前页序合并。
                </p>
              )}
              {orderOpen && (
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-xs text-muted-foreground">
                      默认按勾选先后排列；全选时按当前列表顺序。可上下调整。
                    </p>
                    {orderChanged && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 shrink-0 px-2 text-xs"
                        disabled={downloading}
                        onClick={() => setOrderedIds([...resourceIds])}
                      >
                        恢复默认顺序
                      </Button>
                    )}
                  </div>
                  <ol
                    className="max-h-48 divide-y overflow-y-auto rounded-md border bg-background"
                    aria-label="合并页序列表"
                  >
                    {orderedIds.map((id, index) => {
                      const summary = summaryById.get(id);
                      const name = summary?.name ?? `素材 #${id}`;
                      return (
                        <li key={id} className="flex items-center gap-1.5 px-2.5 py-1.5 text-sm">
                          <span className="w-6 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                            {index + 1}
                          </span>
                          <span className="min-w-0 flex-1 truncate" title={name}>{name}</span>
                          {summary && (
                            <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:inline">
                              ID {summary.id} · v{summary.version_no}
                            </span>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 shrink-0"
                            aria-label={`上移第 ${index + 1} 项`}
                            title="上移"
                            disabled={index === 0 || downloading}
                            onClick={() => movePage(index, -1)}
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 shrink-0"
                            aria-label={`下移第 ${index + 1} 项`}
                            title="下移"
                            disabled={index === orderedIds.length - 1 || downloading}
                            onClick={() => movePage(index, 1)}
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </Button>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              )}
            </section>
          )}

          <ResourceDownloadFormatOptions
            disabled={downloading}
            activeFormat={activeFormat}
            progress={progress}
            resolution={resolution}
            onResolutionChange={setResolution}
            onSelect={(format) => void runDownload(format)}
            pngDescriptionPrefix="所选预览图"
            archiveDescription="包含所选 PPT、可用字体文件和缺失字体清单"
            merged={mode === "merged"}
            showPng={mode === "separate"}
          />
        </div>

        <DialogFooter className="border-t bg-muted/20 px-6 py-3">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {downloading ? "取消下载" : "取消"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ModeOption({
  active,
  disabled,
  icon: Icon,
  title,
  detail,
  onClick,
}: {
  active: boolean;
  disabled: boolean;
  icon: React.ElementType<{ className?: string }>;
  title: string;
  detail: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
        active ? "border-primary bg-primary/5" : "hover:bg-muted/50",
      )}
    >
      <span className="flex items-center gap-2 text-sm font-medium">
        <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
        {title}
      </span>
      <span className="mt-1 block text-xs font-normal text-muted-foreground">{detail}</span>
    </button>
  );
}
