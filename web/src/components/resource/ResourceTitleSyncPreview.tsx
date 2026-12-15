import { AlertCircle, ArrowRight, Loader2, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type TitleSyncStatus = "rendering" | "ready" | "error";

export interface TitleSyncPreviewState {
  sessionId: string;
  oldTitle: string;
  newTitle: string;
  baseVersionNo: number;
  status: TitleSyncStatus;
  previewUrl: string | null;
  previewLoaded: boolean;
  message: string;
  error: string | null;
  templateId?: number | null;
  templateName?: string | null;
  removedTitle?: string | null;
}

interface ResourceTitleSyncPreviewProps {
  state: TitleSyncPreviewState;
  oldPreviewUrl: string | null;
  nextVersionNo: number;
  saving: "only-name" | "iterate" | null;
  onPreviewLoad: () => void;
  onPreviewError: () => void;
  onRetry: () => void;
  onBack: () => void;
  onSaveOnly: () => void;
  onCommit: () => void;
  onChangeTemplate?: () => void;
}

/** Preview a rewritten slide title before the user decides whether to iterate. */
export function ResourceTitleSyncPreview({
  state,
  oldPreviewUrl,
  nextVersionNo,
  saving,
  onPreviewLoad,
  onPreviewError,
  onRetry,
  onBack,
  onSaveOnly,
  onCommit,
  onChangeTemplate,
}: ResourceTitleSyncPreviewProps) {
  const ready = state.status === "ready" && state.previewLoaded;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto px-0.5 pb-2">
        {(state.templateName || state.removedTitle) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3 py-2 text-xs">
            <span className="min-w-0 text-muted-foreground">
              {state.templateName
                ? <>标题样式来自标准模板 <span className="font-medium text-foreground">{state.templateName}</span></>
                : "已从标准模板添加标题占位符"}
              {state.removedTitle ? <>，并移除旧标题「{state.removedTitle}」</> : null}
            </span>
            {onChangeTemplate && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 shrink-0 px-2 text-xs"
                onClick={onChangeTemplate}
                disabled={saving != null}
              >
                更换模板
              </Button>
            )}
          </div>
        )}
        <div className="rounded-lg border bg-muted/20 p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">页面标题</span>
            <span className="max-w-full truncate font-medium text-muted-foreground line-through">{state.oldTitle || "（空）"}</span>
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="break-all font-medium">{state.newTitle}</span>
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground">
            新标题暂时只写入一份临时 PPT；只有点击「同步标题并迭代」后才会创建 v{nextVersionNo}。
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <figure className="overflow-hidden rounded-lg border bg-muted/20">
            <div className="flex aspect-video items-center justify-center bg-black/[0.03]">
              {oldPreviewUrl ? (
                <img src={oldPreviewUrl} alt={`当前版本标题：${state.oldTitle}`} className="h-full w-full object-contain" />
              ) : (
                <span className="px-4 text-center text-xs text-muted-foreground">当前预览图不可用</span>
              )}
            </div>
            <figcaption className="border-t px-3 py-2 text-xs text-muted-foreground">当前版本 · v{state.baseVersionNo}</figcaption>
          </figure>

          <figure className="overflow-hidden rounded-lg border bg-muted/20">
            <div className="relative flex aspect-video items-center justify-center bg-black/[0.03]">
              {state.status !== "error" && state.previewUrl && (
                <img
                  src={state.previewUrl}
                  alt={`新标题预览：${state.newTitle}`}
                  className={cn("h-full w-full object-contain transition-opacity", state.previewLoaded ? "opacity-100" : "opacity-0")}
                  onLoad={onPreviewLoad}
                  onError={onPreviewError}
                />
              )}
              {state.status === "rendering" && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground">
                  <Loader2 className="h-6 w-6 animate-spin" />
                  <span>{state.message || "正在转换 PPT 为新预览…"}</span>
                </div>
              )}
              {state.status === "ready" && !state.previewLoaded && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground">
                  <Loader2 className="h-6 w-6 animate-spin" />
                  <span>正在加载新预览图…</span>
                </div>
              )}
              {state.status === "error" && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center">
                  <AlertCircle className="h-5 w-5 text-destructive" />
                  <p className="text-sm font-medium">图片生成失败</p>
                  <p className="line-clamp-3 text-xs text-muted-foreground">{state.error || "请重新渲染后重试"}</p>
                  <Button type="button" variant="outline" size="sm" disabled={saving != null} onClick={onRetry}>
                    <RefreshCw className="mr-1.5 h-3.5 w-3.5" />重新渲染
                  </Button>
                </div>
              )}
            </div>
            <figcaption className="flex items-center justify-between border-t px-3 py-2 text-xs text-muted-foreground">
              <span>新标题预览</span>
              <span className="tabular-nums">v{nextVersionNo}</span>
            </figcaption>
          </figure>
        </div>

        <p className="text-xs leading-5 text-muted-foreground">
          新预览请重点核对标题的字体、字号、颜色与位置；标题过长可能发生换行或溢出，可返回修改名称。旧版本、已有放映和分享链接不受影响。
        </p>
      </div>

      <div className="flex shrink-0 flex-col-reverse gap-2 border-t bg-background pt-3 sm:flex-row sm:items-center sm:justify-between">
        <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-muted-foreground" onClick={onBack} disabled={saving != null}>
          返回修改
        </Button>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={onSaveOnly} disabled={saving != null}>
            {saving === "only-name" && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            仅改名称
          </Button>
          <Button type="button" onClick={onCommit} disabled={saving != null || !ready}>
            {saving === "iterate" && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            同步标题并迭代
          </Button>
        </div>
      </div>
    </div>
  );
}
