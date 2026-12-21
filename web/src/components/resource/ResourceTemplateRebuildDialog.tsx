import * as React from "react";
import { AlertCircle, CheckCircle2, Loader2, RefreshCw } from "lucide-react";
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
import { TitleTemplatePickerDialog } from "@/components/resource/TitleTemplatePickerDialog";
import { api, apiNdjson } from "@/lib/api";
import { parsePreviewRenderEvent } from "@/lib/resourceImportStream";
import type { TemplateItem } from "@/lib/types";

export interface TemplateRebuildTarget {
  resource_id: number;
  current_name: string;
  title: string;
  old_preview_url: string | null;
}

interface PreviewState {
  status: "pending" | "rendering" | "ready" | "error";
  sessionId: string | null;
  previewUrl: string | null;
  loaded: boolean;
  message: string;
  committed: boolean;
  committing: boolean;
  commitError: string;
}

interface ResourceTemplateRebuildDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targets: TemplateRebuildTarget[];
  onCompleted: () => void;
}

export function ResourceTemplateRebuildDialog({
  open,
  onOpenChange,
  targets,
  onCompleted,
}: ResourceTemplateRebuildDialogProps) {
  const [rows, setRows] = React.useState<TemplateRebuildTarget[]>([]);
  const [selectedTemplate, setSelectedTemplate] = React.useState<TemplateItem | null>(null);
  const [templatePickerOpen, setTemplatePickerOpen] = React.useState(false);
  const [phase, setPhase] = React.useState<"setup" | "previews">("setup");
  const [previews, setPreviews] = React.useState<Record<number, PreviewState>>({});
  const [running, setRunning] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const sessionsRef = React.useRef<Set<string>>(new Set());
  const abortRef = React.useRef<AbortController | null>(null);
  const wasOpenRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  const submittingRef = React.useRef(false);

  React.useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    setRows(targets.map((target) => ({ ...target, title: target.title.trim() })));
    setSelectedTemplate(null);
    setTemplatePickerOpen(false);
    setPhase("setup");
    setPreviews({});
    setRunning(false);
    setSubmitting(false);
  }, [open, targets]);

  const releaseSessions = React.useCallback(() => {
    for (const sessionId of sessionsRef.current) {
      void api(`/api/resource-import/${sessionId}`, { method: "DELETE" }).catch(() => undefined);
    }
    sessionsRef.current.clear();
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      if (!submittingRef.current) releaseSessions();
    };
  }, [releaseSessions]);

  const updatePreview = (resourceId: number, change: Partial<PreviewState>) => {
    setPreviews((current) => {
      const previous = current[resourceId] ?? {
        status: "pending", sessionId: null, previewUrl: null, loaded: false,
        message: "", committed: false, committing: false, commitError: "",
      };
      return { ...current, [resourceId]: { ...previous, ...change } };
    });
  };

  const generatePreviews = async () => {
    if (!selectedTemplate) {
      toast.error("请先选择一个标准模板");
      return;
    }
    if (rows.some((row) => !row.title.trim())) {
      toast.error("每个选中的旧页面都需要填写标题");
      return;
    }
    if (rows.some((row) => row.title.trim().length > 120)) {
      toast.error("标题不能超过 120 个字符");
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setPhase("previews");
    setPreviews(Object.fromEntries(rows.map((row) => [row.resource_id, {
      status: "pending", sessionId: null, previewUrl: null, loaded: false,
      message: "等待生成预览", committed: false, committing: false, commitError: "",
    }])));
    for (const row of rows) {
      if (controller.signal.aborted) break;
      const title = row.title.trim();
      updatePreview(row.resource_id, { status: "rendering", message: "正在用标准模板生成新页面…", commitError: "" });
      try {
        const prepared = await api<{
          supported: boolean; session_id?: string; message?: string;
        }>(`/api/resources/${row.resource_id}/title-sync/preview`, {
          method: "POST",
          json: { name: title, template_id: selectedTemplate.id, rebuild_from_template: true },
        });
        if (!prepared.supported || !prepared.session_id) {
          throw new Error(prepared.message || "该标准模板暂不支持生成页面");
        }
        const sessionId = prepared.session_id;
        if (controller.signal.aborted) {
          await api(`/api/resource-import/${sessionId}`, { method: "DELETE" }).catch(() => undefined);
          break;
        }
        sessionsRef.current.add(sessionId);
        updatePreview(row.resource_id, { sessionId, message: "正在生成新页面预览…" });
        let previewUrl: string | null = null;
        let completed = false;
        await apiNdjson<unknown, { preview_status?: string; preview_count?: number }>(
          `/api/resource-import/${sessionId}/previews`,
          (raw) => {
            const event = parsePreviewRenderEvent(raw, sessionId, 1, window.location.origin);
            if (event.type === "page") previewUrl = event.preview_url;
            else if (event.type === "completed") completed = true;
            else if (event.type === "error") throw new Error(event.message);
            else if (event.message) updatePreview(row.resource_id, { message: event.message });
          },
          { method: "POST", signal: controller.signal },
        );
        if (!completed || !previewUrl) throw new Error("图片渲染结果不完整，请重试");
        updatePreview(row.resource_id, { status: "ready", previewUrl, message: "预览已生成，请核对页面和标题" });
      } catch (error) {
        if (controller.signal.aborted) break;
        updatePreview(row.resource_id, {
          status: "error", message: error instanceof Error ? error.message : "生成预览失败，请重试",
        });
      }
    }
    if (!controller.signal.aborted) setRunning(false);
    else releaseSessions();
  };

  const submitReplacements = async () => {
    const successful = rows.filter((row) => previews[row.resource_id]?.status === "ready" && previews[row.resource_id]?.loaded);
    if (successful.length === 0) {
      toast.error("还没有核对通过的替换预览");
      return;
    }
    setSubmitting(true);
    submittingRef.current = true;
    let replaced = 0;
    let failed = 0;
    for (const row of successful) {
      const preview = previews[row.resource_id];
      if (!preview.sessionId || preview.committed) continue;
      updatePreview(row.resource_id, { committing: true, commitError: "" });
      try {
        await api(`/api/resources/${row.resource_id}/title-sync/${preview.sessionId}/commit-rebuild`, { method: "POST" });
        sessionsRef.current.delete(preview.sessionId);
        updatePreview(row.resource_id, { committed: true, committing: false });
        replaced += 1;
        if (!mountedRef.current) break;
      } catch (error) {
        failed += 1;
        updatePreview(row.resource_id, {
          committing: false, commitError: error instanceof Error ? error.message : "替换失败，请重试",
        });
      }
    }
    if (replaced > 0) onCompleted();
    submittingRef.current = false;
    setSubmitting(false);
    if (!mountedRef.current) {
      releaseSessions();
      return;
    }
    if (failed === 0) {
      toast.success(`已用标准模板原位重做 ${replaced} 页，并保留旧版本`);
      releaseSessions();
      onOpenChange(false);
    } else {
      toast.error(`${replaced} 页已替换，${failed} 页失败；失败项可以直接重试`);
    }
  };

  const close = (nextOpen: boolean) => {
    if (!nextOpen && (running || submitting)) {
      toast.info("正在处理模板预览或替换，请稍候");
      return;
    }
    if (!nextOpen) {
      abortRef.current?.abort();
      releaseSessions();
      setTemplatePickerOpen(false);
    }
    onOpenChange(nextOpen);
  };

  const readyPreviews = rows.filter((row) => previews[row.resource_id]?.status === "ready" && previews[row.resource_id]?.loaded);
  const failedPreviews = rows.filter((row) => previews[row.resource_id]?.status === "error");
  const uncommittedReady = readyPreviews.filter((row) => !previews[row.resource_id]?.committed);
  const allReadyCommitted = readyPreviews.length > 0 && uncommittedReady.length === 0;

  return (
    <>
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="flex max-h-[min(920px,94vh)] max-w-5xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b px-6 py-4">
          <DialogTitle>标准模板原位重做</DialogTitle>
          <DialogDescription>
            用所选标准模板和填写的标题生成新版本替换当前页。素材 ID、权限和引用保留，旧版本仍可查看。
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">1. 填写每页的新标题</h3>
            <div className="space-y-2">
              {rows.map((row) => (
                <div key={row.resource_id} className="grid gap-2 rounded-md border p-3 sm:grid-cols-[160px_minmax(0,1fr)] sm:items-center">
                  <div className="overflow-hidden rounded border bg-muted">
                    {row.old_preview_url ? <img src={row.old_preview_url} alt="" className="aspect-video w-full object-contain" /> : <span className="flex aspect-video items-center justify-center text-xs text-muted-foreground">无旧页预览</span>}
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">旧页面：{row.current_name || `素材 #${row.resource_id}`}</p>
                    <Input
                      aria-label={`新页面标题 ${row.resource_id}`}
                      value={row.title}
                      maxLength={120}
                      disabled={phase === "previews"}
                      onChange={(event) => setRows((current) => current.map((entry) => entry.resource_id === row.resource_id ? { ...entry, title: event.target.value } : entry))}
                    />
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="space-y-2">
            <h3 className="text-base font-semibold">2. 标题样式模板 <span className="text-destructive">*</span></h3>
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
              <Button type="button" variant="outline" size="sm" className="shrink-0" disabled={phase === "previews"} onClick={() => setTemplatePickerOpen(true)}>
                {selectedTemplate ? "更换模板" : "选择模板"}
              </Button>
            </div>
          </section>

          {phase === "previews" && (
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">3. 核对替换预览后确认</h3>
                {running && <span className="text-xs text-muted-foreground">正在生成 {Object.values(previews).filter((item) => item.status === "rendering").length} 页预览…</span>}
              </div>
              <ul className="space-y-3">
                {rows.map((row) => {
                  const preview = previews[row.resource_id];
                  if (!preview) return null;
                  return (
                    <li key={row.resource_id} className="rounded-lg border p-3">
                      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-medium">{row.title}</span>
                        {preview.status === "ready" && <Badge variant={preview.loaded ? "default" : "secondary"}>{preview.loaded ? "预览已核对" : "加载预览"}</Badge>}
                        {preview.status === "rendering" && <Badge variant="secondary"><Loader2 className="h-3 w-3 animate-spin" />生成中</Badge>}
                        {preview.status === "error" && <Badge variant="destructive">生成失败</Badge>}
                        {preview.committed && <Badge><CheckCircle2 className="h-3 w-3" />已替换</Badge>}
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <figure className="overflow-hidden rounded-md border bg-muted">
                          {row.old_preview_url ? <img src={row.old_preview_url} alt={`旧页面 ${row.current_name}`} className="aspect-video w-full object-contain" /> : <span className="flex aspect-video items-center justify-center text-xs text-muted-foreground">无旧页预览</span>}
                          <figcaption className="border-t px-2 py-1 text-xs text-muted-foreground">当前旧页面</figcaption>
                        </figure>
                        <figure className="overflow-hidden rounded-md border bg-muted">
                          {preview.previewUrl ? (
                            <img
                              src={preview.previewUrl}
                              alt={`新页面 ${row.title}`}
                              className="aspect-video w-full object-contain"
                              onLoad={() => updatePreview(row.resource_id, { loaded: true })}
                              onError={() => updatePreview(row.resource_id, { status: "error", loaded: false, message: "预览图片加载失败，请重试" })}
                            />
                          ) : <span className="flex aspect-video items-center justify-center px-3 text-center text-xs text-muted-foreground">{preview.status === "error" ? preview.message : "等待生成新页面预览…"}</span>}
                          <figcaption className="border-t px-2 py-1 text-xs text-muted-foreground">标准模板生成的新页面</figcaption>
                        </figure>
                      </div>
                      {preview.status === "error" && <p role="alert" className="mt-2 text-xs text-destructive">{preview.message}</p>}
                      {preview.commitError && <p role="alert" className="mt-2 text-xs text-destructive">{preview.commitError}</p>}
                    </li>
                  );
                })}
              </ul>
              {failedPreviews.length > 0 && <p className="flex items-start gap-2 text-xs text-amber-700"><AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />有 {failedPreviews.length} 页预览生成失败，这些页面不会替换；可以关闭后重试。</p>}
            </section>
          )}
        </div>
        <DialogFooter className="shrink-0 border-t px-6 py-3">
          {phase === "setup" ? (
            <>
              <Button type="button" variant="outline" disabled={running} onClick={() => close(false)}>取消</Button>
              <Button type="button" disabled={running || !selectedTemplate || rows.some((row) => !row.title.trim())} onClick={() => void generatePreviews()}>
                <RefreshCw className="h-4 w-4" />生成替换预览
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" disabled={running || submitting} onClick={() => { releaseSessions(); setPhase("setup"); setPreviews({}); }}>返回修改</Button>
              <Button type="button" disabled={running || submitting || allReadyCommitted || !readyPreviews.some((row) => previews[row.resource_id]?.loaded)} onClick={() => void submitReplacements()}>
                {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                {allReadyCommitted ? "已完成替换" : submitting ? "正在替换…" : `确认替换 ${uncommittedReady.length} 页`}
              </Button>
            </>
          )}
        </DialogFooter>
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
