import * as React from "react";
import { AlertCircle, ArrowRight, Loader2, RefreshCw, ZoomIn } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { TitleTemplatePickerDialog } from "@/components/resource/TitleTemplatePickerDialog";
import { api, apiNdjson } from "@/lib/api";
import { parsePreviewRenderEvent } from "@/lib/resourceImportStream";
import type { TemplateItem } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface TitleCorrectionTarget {
  resource_id: number;
  current_name: string;
  extracted_title: string;
  suggested_title: string;
  old_preview_url: string | null;
}

interface CorrectionPreview {
  status: "rendering" | "ready" | "error";
  sessionId: string | null;
  previewUrl: string | null;
  loaded: boolean;
  message: string;
  committed: boolean;
}

interface ResourceTitleCorrectionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: TitleCorrectionTarget | null;
  onCompleted: () => void;
}

export function ResourceTitleCorrectionDialog({
  open,
  onOpenChange,
  target,
  onCompleted,
}: ResourceTitleCorrectionDialogProps) {
  const [title, setTitle] = React.useState(() => target?.suggested_title || target?.extracted_title || "");
  const [currentTitle, setCurrentTitle] = React.useState("");
  const [selectedTemplate, setSelectedTemplate] = React.useState<TemplateItem | null>(null);
  const [templatePickerOpen, setTemplatePickerOpen] = React.useState(false);
  const [zoomedImage, setZoomedImage] = React.useState<{ src: string; alt: string } | null>(null);
  const [phase, setPhase] = React.useState<"setup" | "preview">("setup");
  const [preview, setPreview] = React.useState<CorrectionPreview | null>(null);
  const [running, setRunning] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const sessionRef = React.useRef<string | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const wasOpenRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  const submittingRef = React.useRef(false);

  React.useEffect(() => {
    if (!zoomedImage) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setZoomedImage(null);
    };
    window.addEventListener("keydown", handleEscape, true);
    return () => window.removeEventListener("keydown", handleEscape, true);
  }, [zoomedImage]);

  const releaseSession = React.useCallback(() => {
    if (!sessionRef.current) return;
    void api(`/api/resource-import/${sessionRef.current}`, { method: "DELETE" }).catch(() => undefined);
    sessionRef.current = null;
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      if (!submittingRef.current) releaseSession();
    };
  }, [releaseSession]);

  React.useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    setTitle(target?.suggested_title || target?.extracted_title || "");
    setCurrentTitle("");
    setSelectedTemplate(null);
    setTemplatePickerOpen(false);
    setPhase("setup");
    setPreview(null);
    setRunning(false);
    setSubmitting(false);
  }, [open, target]);

  const generatePreview = async () => {
    if (!target) return;
    if (!title.trim()) {
      toast.error("请填写页面标题");
      return;
    }
    if (title.trim().length > 120) {
      toast.error("标题不能超过 120 个字符");
      return;
    }
    if (!selectedTemplate) {
      toast.error("请先选择一个标准模板");
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setPhase("preview");
    setPreview({
      status: "rendering", sessionId: null, previewUrl: null, loaded: false,
      message: "正在定位旧标题并按模板生成新页面…", committed: false,
    });
    try {
      const prepared = await api<{
        supported: boolean;
        session_id?: string;
        message?: string;
      }>(`/api/resources/${target.resource_id}/title-sync/preview`, {
        method: "POST",
        json: {
          name: title.trim(),
          template_id: selectedTemplate.id,
          current_title: currentTitle.trim() || undefined,
        },
      });
      if (!prepared.supported || !prepared.session_id) {
        throw new Error(prepared.message || "无法用所选模板纠正这个标题");
      }
      const sessionId = prepared.session_id;
      if (controller.signal.aborted) {
        await api(`/api/resource-import/${sessionId}`, { method: "DELETE" }).catch(() => undefined);
        return;
      }
      sessionRef.current = sessionId;
      setPreview({
        status: "rendering", sessionId, previewUrl: null, loaded: false,
        message: "正在生成新页面预览…", committed: false,
      });
      let previewUrl: string | null = null;
      let completed = false;
      await apiNdjson<unknown, { preview_status?: string; preview_count?: number }>(
        `/api/resource-import/${sessionId}/previews`,
        (raw) => {
          const event = parsePreviewRenderEvent(raw, sessionId, 1, window.location.origin);
          if (event.type === "page") previewUrl = event.preview_url;
          else if (event.type === "completed") completed = true;
          else if (event.type === "error") throw new Error(event.message);
          else if (event.message) {
            const message = event.message;
            setPreview((previous) => previous ? { ...previous, message } : previous);
          }
        },
        { method: "POST", signal: controller.signal },
      );
      if (!completed || !previewUrl) throw new Error("图片渲染结果不完整，请重试");
      setPreview((previous) => previous ? {
        ...previous, status: "ready", previewUrl, loaded: false, message: "预览已生成，请核对旧标题是否已删除",
      } : previous);
    } catch (error) {
      if (!controller.signal.aborted) {
        setPreview((previous) => previous ? {
          ...previous,
          status: "error",
          message: error instanceof Error ? error.message : "生成预览失败，请重试",
        } : previous);
      }
    } finally {
      if (!controller.signal.aborted) setRunning(false);
    }
    if (controller.signal.aborted) releaseSession();
  };

  const submitCorrection = async () => {
    if (!target || !preview?.sessionId || preview.status !== "ready" || !preview.loaded || preview.committed || submitting) return;
    setSubmitting(true);
    submittingRef.current = true;
    try {
      const result = await api<{ version_no: number }>(
        `/api/resources/${target.resource_id}/title-sync/${preview.sessionId}/commit-title`,
        { method: "POST" },
      );
      sessionRef.current = null;
      setPreview((previous) => previous ? { ...previous, committed: true } : previous);
      toast.success(`页面标题已纠正，创建新版本 v${result.version_no}`);
      onCompleted();
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存标题纠正失败，请重试");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
      if (!mountedRef.current) releaseSession();
    }
  };

  const close = (nextOpen: boolean) => {
    if (!nextOpen && (running || submitting)) {
      toast.info("正在生成预览或保存新版本，请稍候");
      return;
    }
    if (!nextOpen) {
      abortRef.current?.abort();
      releaseSession();
      setTemplatePickerOpen(false);
      setZoomedImage(null);
    }
    onOpenChange(nextOpen);
  };

  const backToEdit = () => {
    if (running || submitting) return;
    abortRef.current?.abort();
    releaseSession();
    setPhase("setup");
    setPreview(null);
  };

  return (
    <>
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="flex max-h-[min(920px,94vh)] max-w-5xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b px-6 py-4">
          <DialogTitle>用标准模板纠正页面标题</DialogTitle>
          <DialogDescription className="text-base leading-6">
            填写正确的页面标题并选择模板。原页面上的旧标题可由系统自动定位，也可填写它的文字精确匹配后删除。
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
          <section className="grid gap-4 sm:grid-cols-[180px_minmax(0,1fr)] sm:items-start">
            <div className="self-start overflow-hidden rounded-md border bg-muted">
              {target?.old_preview_url ? (
                <button
                  type="button"
                  className="group relative block w-full cursor-zoom-in"
                  aria-label="放大查看当前页面"
                  onClick={() => setZoomedImage({ src: target.old_preview_url || "", alt: `当前页面 ${target.current_name}` })}
                >
                  <img src={target.old_preview_url} alt={`当前页面 ${target.current_name}`} className="aspect-video w-full object-contain" />
                  <span className="absolute right-1.5 top-1.5 flex items-center gap-1 rounded bg-black/60 px-1.5 py-1 text-[10px] text-white"><ZoomIn className="h-3 w-3" />查看大图</span>
                </button>
              ) : (
                <span className="flex aspect-video items-center justify-center px-3 text-center text-xs text-muted-foreground">没有当前页面预览</span>
              )}
            </div>
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="title-correction-title">页面标题 <span className="text-destructive">*</span></Label>
                <Input
                  id="title-correction-title"
                  aria-label="页面标题"
                  value={title}
                  maxLength={120}
                  disabled={phase === "preview"}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="填写纠正后的页面标题"
                />
                <p className="text-xs leading-5 text-muted-foreground">会自动定位原页面上的旧标题，并按所选模板替换。</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="title-correction-current-title">页面当前标题 <span className="text-xs font-normal text-muted-foreground">（选填）</span></Label>
                <Input
                  id="title-correction-current-title"
                  aria-label="页面当前标题"
                  value={currentTitle}
                  maxLength={500}
                  disabled={phase === "preview"}
                  onChange={(event) => setCurrentTitle(event.target.value)}
                  placeholder="填写页面现在显示的错误标题文字"
                />
                <p className="text-xs leading-5 text-muted-foreground">填写后只会删除文字完全一致的旧标题；留空则由系统自动识别。</p>
              </div>
            </div>
          </section>

          <section className="space-y-2">
            <h3 className="text-base font-semibold">标题样式模板 <span className="text-destructive">*</span></h3>
            <div className="flex items-center justify-between gap-4 rounded-lg border bg-muted/20 p-3">
              {selectedTemplate ? (
                <div className="flex min-w-0 items-center gap-3">
                  <div className="h-14 w-24 shrink-0 overflow-hidden rounded border bg-background">
                    {selectedTemplate.preview_url ? (
                      <img src={selectedTemplate.preview_url} alt="" className="h-full w-full object-contain" />
                    ) : (
                      <span className="flex h-full items-center justify-center text-xs text-muted-foreground">无预览</span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{selectedTemplate.name}</p>
                    <p className="mt-1 truncate text-xs text-muted-foreground">
                      {[selectedTemplate.subject, selectedTemplate.series, selectedTemplate.platform, selectedTemplate.ratio].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">还没有选择标准模板</p>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0"
                disabled={phase === "preview"}
                onClick={() => setTemplatePickerOpen(true)}
              >
                {selectedTemplate ? "更换模板" : "选择模板"}
              </Button>
            </div>
          </section>

          {phase === "preview" && preview && (
            <section className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold">核对纠正后的页面</h3>
                {preview.status === "ready" && <Badge variant={preview.loaded ? "default" : "secondary"}>{preview.loaded ? "预览已加载" : "加载预览"}</Badge>}
                {preview.status === "rendering" && <Badge variant="secondary"><Loader2 className="h-3 w-3 animate-spin" />生成中</Badge>}
                {preview.status === "error" && <Badge variant="destructive">生成失败</Badge>}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <figure className="overflow-hidden rounded-md border bg-muted">
                  {target?.old_preview_url ? (
                    <button
                      type="button"
                      className="group relative block w-full cursor-zoom-in"
                      aria-label="放大查看当前页面"
                      onClick={() => setZoomedImage({ src: target.old_preview_url || "", alt: `旧页面 ${target.current_name}` })}
                    >
                      <img src={target.old_preview_url} alt={`旧页面 ${target.current_name}`} className="aspect-video w-full object-contain" />
                      <span className="absolute right-1.5 top-1.5 flex items-center gap-1 rounded bg-black/60 px-1.5 py-1 text-[10px] text-white"><ZoomIn className="h-3 w-3" />查看大图</span>
                    </button>
                  ) : <span className="flex aspect-video items-center justify-center text-xs text-muted-foreground">无旧页预览</span>}
                  <figcaption className="border-t px-2 py-1.5 text-sm text-muted-foreground">当前页面</figcaption>
                </figure>
                <figure className="overflow-hidden rounded-md border bg-muted">
                  {preview.previewUrl ? (
                    <button
                      type="button"
                      className="group relative block w-full cursor-zoom-in"
                      aria-label="放大查看纠正后的页面"
                      onClick={() => setZoomedImage({ src: preview.previewUrl || "", alt: `纠正后的页面 ${title}` })}
                    >
                      <img
                        src={preview.previewUrl}
                        alt={`纠正后的页面 ${title}`}
                        className="aspect-video w-full object-contain"
                        onLoad={() => setPreview((previous) => previous ? { ...previous, loaded: true } : previous)}
                        onError={() => setPreview((previous) => previous ? { ...previous, status: "error", loaded: false, message: "预览图片加载失败，请重试" } : previous)}
                      />
                      <span className="absolute right-1.5 top-1.5 flex items-center gap-1 rounded bg-black/60 px-1.5 py-1 text-[10px] text-white"><ZoomIn className="h-3 w-3" />查看大图</span>
                    </button>
                  ) : (
                    <span className="flex aspect-video items-center justify-center px-3 text-center text-sm text-muted-foreground">
                      {preview.status === "error" ? preview.message : "等待生成新页面预览…"}
                    </span>
                  )}
                  <figcaption className="border-t px-2 py-1.5 text-sm text-muted-foreground">模板标题写入后的页面</figcaption>
                </figure>
              </div>
              {preview.status === "error" && <p role="alert" className="flex items-start gap-2 text-sm text-destructive"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{preview.message}</p>}
              {preview.status === "ready" && <p className="flex items-start gap-2 text-sm text-muted-foreground"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />请确认旧标题已消失、新标题样式正确，且正文没有被误删。</p>}
            </section>
          )}
        </div>

        <DialogFooter className="shrink-0 border-t px-6 py-3">
          {phase === "setup" ? (
            <>
              <Button type="button" variant="outline" disabled={running || submitting} onClick={() => close(false)}>取消</Button>
              <Button
                type="button"
                disabled={running || submitting || !selectedTemplate || !title.trim()}
                onClick={() => void generatePreview()}
              >
                <RefreshCw className="h-4 w-4" />生成纠正预览
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" disabled={running || submitting} onClick={backToEdit}>返回修改</Button>
              <Button
                type="button"
                disabled={running || submitting || preview?.status !== "ready" || !preview.loaded || preview.committed}
                onClick={() => void submitCorrection()}
              >
                {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowRight className="h-4 w-4" />}
                确认纠正并创建新版本
              </Button>
            </>
          )}
        </DialogFooter>
        <Dialog open={zoomedImage !== null} onOpenChange={(nextOpen) => { if (!nextOpen) setZoomedImage(null); }}>
          <DialogContent
            className="max-w-[min(1400px,96vw)] gap-3 p-3 sm:p-4"
            onEscapeKeyDown={(event) => event.stopPropagation()}
          >
            <DialogHeader>
              <DialogTitle className="text-base">查看大图</DialogTitle>
              <DialogDescription className="sr-only">{zoomedImage?.alt || "页面预览大图"}</DialogDescription>
            </DialogHeader>
            {zoomedImage && <img src={zoomedImage.src} alt={zoomedImage.alt} className="max-h-[82vh] w-full rounded-md object-contain" />}
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
    <TitleTemplatePickerDialog
      open={templatePickerOpen}
      onOpenChange={setTemplatePickerOpen}
      selectedId={selectedTemplate?.id ?? null}
      onSelect={(template) => {
        setSelectedTemplate(template);
        setTemplatePickerOpen(false);
      }}
    />
    </>
  );
}
