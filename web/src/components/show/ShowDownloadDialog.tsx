import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Download,
  FileText,
  FileType,
  Image as ImageIcon,
  Loader2,
  PackageOpen,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { FontCheckPanel } from "@/components/common/FontCheckPanel";
import {
  detectLocalFonts,
  fetchShowFonts,
  LocalFontInfo,
} from "@/lib/fonts";
import { api, type DownloadTaskSnapshotPayload } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useSiteConfig } from "@/stores/site-config";
import { useDownloadManager, type DownloadTask } from "@/stores/download-manager";
import { Show } from "@/lib/types";

interface ShowDownloadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  show: Show | null;
}

type DownloadType = "pdf" | "pptx_images" | "pptx" | "pptx_embedded" | "pptx_fonts";

interface CreateDownloadResponse {
  task_id: number;
  track_code: string;
  message: string;
  reused?: boolean;
  task?: DownloadTaskSnapshotPayload;
}

const DOWNLOAD_TYPE_LABEL: Record<DownloadType, string> = {
  pdf: "PDF（纯图）",
  pptx_images: "PPT（纯图）",
  pptx: "PPT（无内嵌字体）",
  pptx_embedded: "PPT（内嵌字体）",
  pptx_fonts: "ZIP（PPT + 字体包）",
};

function formatFileSize(bytes?: number): string {
  if (bytes == null || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function ShowDownloadDialog({ open, onOpenChange, show }: ShowDownloadDialogProps) {
  const [submitting, setSubmitting] = React.useState<DownloadType | null>(null);
  const [submitError, setSubmitError] = React.useState("");
  const [currentTaskId, setCurrentTaskId] = React.useState<number | null>(null);
  const [local, setLocal] = React.useState<LocalFontInfo | null>(null);
  const [wmEnabled, setWmEnabled] = React.useState(false);
  const [wmUserName, setWmUserName] = React.useState(true);
  const [wmPlatform, setWmPlatform] = React.useState(false);

  const submittingRef = React.useRef<DownloadType | null>(null);
  const contextTokenRef = React.useRef(0);
  const mountedRef = React.useRef(true);

  const { user } = useAuth();
  const siteName = useSiteConfig((s) => s.siteName);
  const tasks = useDownloadManager((s) => s.tasks);
  const addTask = useDownloadManager((s) => s.addTask);
  const downloadTaskFile = useDownloadManager((s) => s.downloadTaskFile);

  React.useEffect(() => () => { mountedRef.current = false; }, []);

  // Watermark is opt-in on every new dialog context. Never remember a prior choice.
  React.useEffect(() => {
    contextTokenRef.current += 1;
    submittingRef.current = null;
    setSubmitting(null);
    setSubmitError("");
    setCurrentTaskId(null);
    setWmEnabled(false);
    setWmUserName(true);
    setWmPlatform(false);
    if (!open) setLocal(null);
  }, [open, show?.id]);

  const watermarkText = React.useMemo(() => {
    if (!wmEnabled) return "";
    const parts: string[] = [];
    if (wmUserName && user) parts.push(user.name || user.username);
    if (wmPlatform) parts.push(siteName);
    // 后端会自动追加追踪编码；没有附加文字时仍需要让后端知道要启用水印。
    return parts.length > 0 ? parts.join(" | ") : "__enabled__";
  }, [wmEnabled, wmUserName, wmPlatform, user, siteName]);

  const { data: fontSource } = useQuery({
    queryKey: ["show-fonts", show?.id],
    queryFn: () => fetchShowFonts(show!.id),
    enabled: open && !!show,
    staleTime: 30_000,
  });

  React.useEffect(() => {
    if (open && fontSource) setLocal(detectLocalFonts(fontSource));
  }, [open, fontSource]);

  if (!show) return null;

  const showTasks = [...tasks.values()]
    .filter((task) => task.showId === show.id)
    .sort((a, b) => b.taskId - a.taskId);
  const activeTask = showTasks.find((task) => task.status === "pending" || task.status === "processing") ?? null;
  const focusedTask = currentTaskId != null ? tasks.get(currentTaskId) ?? null : activeTask;
  const visibleTask = focusedTask?.showId === show.id ? focusedTask : activeTask;
  const accessibleCount = show.resources.filter((r) => r.accessible).length;
  const isSubmitting = submitting != null;
  const isBusy = isSubmitting || activeTask != null;

  const changeOpen = (next: boolean) => {
    // Keep the dialog alive until the short create request has been accepted or
    // failed. Generation itself is background work and the dialog may close.
    if (!next && submittingRef.current != null) return;
    onOpenChange(next);
  };

  const submitDownload = async (downloadType: DownloadType) => {
    if (!show || submittingRef.current != null || activeTask != null) return;
    const requestType = downloadType === "pptx_embedded" || downloadType === "pptx_fonts" ? "pptx" : downloadType;
    const withFonts = downloadType === "pptx_fonts";
    const embedFonts = downloadType === "pptx_embedded";
    const contextToken = contextTokenRef.current;
    submittingRef.current = downloadType;
    setSubmitting(downloadType);
    setSubmitError("");
    try {
      const res = await api<CreateDownloadResponse>("/api/downloads/create", {
        method: "POST",
        json: {
          show_id: show.id,
          download_type: requestType,
          watermark: watermarkText,
          with_fonts: withFonts,
          embed_fonts: embedFonts,
        },
      });
      addTask(res.task_id, show.name, res.track_code, {
        showId: show.id,
        format: downloadType,
        watermarkRequested: watermarkText !== "",
        task: res.task,
      });
      if (mountedRef.current && contextTokenRef.current === contextToken) setCurrentTaskId(res.task_id);
    } catch (err) {
      if (mountedRef.current && contextTokenRef.current === contextToken) {
        setSubmitError(err instanceof Error ? err.message : "提交失败，请重试");
      }
    } finally {
      if (contextTokenRef.current === contextToken) {
        submittingRef.current = null;
        if (mountedRef.current) setSubmitting(null);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="flex max-h-[90vh] max-w-3xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b px-6 py-4">
          <DialogTitle className="text-base font-semibold">下载放映</DialogTitle>
          <DialogDescription className="sr-only">
            {show.name} · 共 {accessibleCount} 项可下载资源
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-[1fr_260px]">
          <div className="flex min-h-0 flex-col overflow-y-auto border-b px-6 py-4 md:border-b-0 md:border-r">
            <div className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              选择下载格式
            </div>
            <div className="space-y-2">
              <DownloadRow icon={<FileText className="h-4 w-4" />} title="PPT（内嵌字体）" desc="字体写入 PPT，需使用支持内嵌字体的软件"
                onClick={() => void submitDownload("pptx_embedded")} disabled={isBusy || (visibleTask?.status === "completed" && visibleTask.format === "pptx_embedded")}
                loading={submitting === "pptx_embedded"} generated={visibleTask?.status === "completed" && visibleTask.format === "pptx_embedded"} />
              <DownloadRow icon={<FileType className="h-4 w-4" />} title="PPT（无内嵌字体）" desc="保留可编辑文字，不在文件中嵌入字体"
                onClick={() => void submitDownload("pptx")} disabled={isBusy || (visibleTask?.status === "completed" && visibleTask.format === "pptx")}
                loading={submitting === "pptx"} generated={visibleTask?.status === "completed" && visibleTask.format === "pptx"} />
              <DownloadRow icon={<PackageOpen className="h-4 w-4" />} title="ZIP（PPT + 字体包）" desc="可编辑 PPT 与所需字体一起打包"
                onClick={() => void submitDownload("pptx_fonts")} disabled={isBusy || (visibleTask?.status === "completed" && visibleTask.format === "pptx_fonts")}
                loading={submitting === "pptx_fonts"} generated={visibleTask?.status === "completed" && visibleTask.format === "pptx_fonts"} />
              <DownloadRow icon={<ImageIcon className="h-4 w-4" />} title="PPT（纯图）" desc="每张高清预览图生成一页幻灯片"
                onClick={() => void submitDownload("pptx_images")} disabled={isBusy || (visibleTask?.status === "completed" && visibleTask.format === "pptx_images")}
                loading={submitting === "pptx_images"} generated={visibleTask?.status === "completed" && visibleTask.format === "pptx_images"} />
              <DownloadRow icon={<FileText className="h-4 w-4" />} title="PDF（纯图）" desc="将高清预览图拼合为 PDF，不受字体影响"
                onClick={() => void submitDownload("pdf")} disabled={isBusy || (visibleTask?.status === "completed" && visibleTask.format === "pdf")}
                loading={submitting === "pdf"} generated={visibleTask?.status === "completed" && visibleTask.format === "pdf"} />
            </div>

            <div className="mt-4">
              <div className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">字体状态</div>
              <FontCheckPanel local={local} />
            </div>
          </div>

          <div className="flex min-h-0 flex-col overflow-y-auto bg-muted/20 px-5 py-4">
            <div className="mb-3 text-xs font-medium uppercase tracking-wider text-muted-foreground">水印设置</div>
            <Label htmlFor="wm-enabled" className="flex cursor-pointer items-center gap-2 text-sm font-medium">
              <ShieldCheck className="h-4 w-4 text-muted-foreground" />
              <Checkbox id="wm-enabled" checked={wmEnabled} onCheckedChange={(v) => setWmEnabled(!!v)} disabled={isBusy} />
              添加下载水印
            </Label>
            {!wmEnabled && (
              <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                默认导出无水印。需要追溯时再开启，开启后会加入唯一追踪编码。
              </p>
            )}
            {wmEnabled && (
              <div className="mt-3 space-y-2.5 pl-1">
                <WmOption id="wm-track" label="追踪编码" desc="自动嵌入唯一追踪码" checked disabled onChange={() => {}} />
                <WmOption id="wm-user" label="下载人姓名" desc={user?.name || user?.username || ""} checked={wmUserName}
                  disabled={isBusy} onChange={(v) => setWmUserName(v)} />
                <WmOption id="wm-platform" label="平台名称" desc={siteName} checked={wmPlatform}
                  disabled={isBusy} onChange={(v) => setWmPlatform(v)} />
                <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
                  启用水印后将自动嵌入唯一追踪编码，可额外叠加姓名或平台信息。
                </p>
              </div>
            )}
          </div>
        </div>

        <div className="relative flex shrink-0 items-center gap-3 border-t px-6 py-3">
          {activeTask && (
            <div className="absolute inset-x-0 top-0 h-0.5 bg-muted" aria-hidden="true">
              <div
                className="h-full bg-primary transition-all"
                style={{ width: `${Math.max(0, Math.min(100, activeTask.progress))}%` }}
              />
            </div>
          )}
          <div className="min-w-0 flex-1" aria-live="polite">
            {submitting ? (
              <p role="status" className="flex items-center gap-2 text-sm">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                <span className="truncate">正在提交 {DOWNLOAD_TYPE_LABEL[submitting]} 下载，请稍候…</span>
              </p>
            ) : submitError ? (
              <p role="alert" className="truncate text-sm text-destructive" title={submitError}>提交失败：{submitError}</p>
            ) : visibleTask ? (
              <TaskFooterSummary task={visibleTask} />
            ) : null}
          </div>
          {!submitting && visibleTask?.status === "completed" && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0"
              onClick={() => { void downloadTaskFile(visibleTask.taskId).catch(() => {}); }}
              disabled={visibleTask.fileState === "downloading"}
            >
              {visibleTask.fileState === "downloading" ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="mr-1 h-3.5 w-3.5" />}
              {visibleTask.fileState === "downloading" ? "正在准备…" : visibleTask.fileState === "started" ? "再次下载文件" : "重试下载文件"}
            </Button>
          )}
          {!submitting && visibleTask
            && (visibleTask.status === "failed" || visibleTask.status === "cancelled")
            && visibleTask.format && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0"
              onClick={() => void submitDownload(visibleTask.format as DownloadType)}
            >
              重新生成
            </Button>
          )}
          <Button variant="outline" size="sm" className="shrink-0" onClick={() => changeOpen(false)} disabled={isSubmitting}>关闭</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A single compact footer line replaces a growing feedback card. */
function TaskFooterSummary({ task }: { task: DownloadTask }) {
  if (task.status === "pending" || task.status === "processing") {
    const percent = Math.max(0, Math.min(100, task.progress));
    return (
      <div role="status">
        <div className="flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
          <span className="truncate font-medium">
            {task.status === "pending" ? "已排队，等待生成" : "正在生成文件"}
            {task.format && <span className="font-normal text-muted-foreground"> · {DOWNLOAD_TYPE_LABEL[task.format as DownloadType] ?? task.format}</span>}
          </span>
          <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{percent}%</span>
        </div>
        {task.statusWarning ? (
          <p className="mt-0.5 truncate text-[11px] text-amber-800" title={task.statusWarning}>{task.statusWarning}</p>
        ) : (
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{task.message || "下载任务正在处理…"} · 可关闭窗口，生成会在后台继续。</p>
        )}
        <div className="sr-only" role="progressbar" aria-label="下载生成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} />
      </div>
    );
  }

  if (task.status === "failed") {
    return (
      <div role="alert" className="min-w-0">
        <div className="flex items-center gap-2 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span className="shrink-0 font-medium">生成失败</span>
          <span className="truncate text-xs" title={task.error}>{task.error || "下载任务处理失败，请重试或联系管理员"}</span>
        </div>
        <p className="mt-0.5 text-[11px] text-muted-foreground">失败的任务不会复用，可以直接重新生成。</p>
      </div>
    );
  }

  if (task.status === "cancelled") {
    return (
      <div role="status" className="min-w-0">
        <div className="flex items-center gap-2 text-sm">
          <Ban className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium">已取消</span>
          <span className="truncate text-xs text-muted-foreground">
            · {task.format ? `${DOWNLOAD_TYPE_LABEL[task.format as DownloadType] ?? task.format} 未生成` : "任务已取消，文件未生成"}
          </span>
        </div>
        <p className="mt-0.5 text-[11px] text-muted-foreground">可以点击“重新生成”再次创建下载任务，或选择其他格式。</p>
      </div>
    );
  }

  const downloading = task.fileState === "downloading";
  return (
    <div role="status" className="min-w-0">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <CheckCircle2 className="h-4 w-4 shrink-0 text-green-700" />
        <span className="shrink-0 font-medium text-green-950">文件已生成</span>
        <span className="truncate text-xs text-muted-foreground" title={task.fileName}>
          · {task.fileName || "下载文件"}{task.fileSize ? ` · ${formatFileSize(task.fileSize)}` : ""}
        </span>
      </div>
      {downloading && <p className="mt-0.5 truncate text-[11px] text-muted-foreground">正在确认文件并请求浏览器开始下载…</p>}
      {task.fileState === "started" && <p className="mt-0.5 truncate text-[11px] text-muted-foreground">已发起浏览器下载；未弹出文件时，可再次下载同一份文件。</p>}
      {task.fileState === "error" && <p role="alert" className="mt-0.5 truncate text-[11px] text-destructive" title={task.fileError}>浏览器未开始下载：{task.fileError || "下载请求失败"}</p>}
      {task.fileState === "idle" && <p className="mt-0.5 truncate text-[11px] text-muted-foreground">正在准备下载文件…</p>}
      </div>
  );
}

function WmOption({ id, label, desc, checked, disabled, onChange }: {
  id: string; label: string; desc: string; checked: boolean; disabled: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <Label htmlFor={id} className="flex cursor-pointer items-start gap-2 rounded-md p-1.5 hover:bg-accent/40">
      <Checkbox id={id} checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(!!v)} className="mt-0.5" />
      <div className="min-w-0">
        <div className="text-xs font-medium">{label}</div>
        {desc && <div className="truncate text-[11px] text-muted-foreground">{desc}</div>}
      </div>
    </Label>
  );
}

function DownloadRow({ icon, title, desc, onClick, disabled, loading, generated }: {
  icon: React.ReactNode; title: string; desc: string; onClick: () => void; disabled?: boolean; loading?: boolean; generated?: boolean;
}) {
  return (
    <div className="group flex items-center gap-3 rounded-lg border bg-card px-3.5 py-2.5 transition-colors hover:border-primary/30 hover:bg-accent/20">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-accent/70 text-muted-foreground transition-colors group-hover:bg-primary/10 group-hover:text-primary">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{title}</div>
        <div className="text-[11px] leading-snug text-muted-foreground">{desc}</div>
      </div>
      <Button variant="outline" size="sm" className="h-7 shrink-0 px-2.5 text-xs" onClick={onClick} disabled={disabled}>
        {loading ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Download className="mr-1 h-3 w-3" />}
        {generated ? "已生成" : loading ? "正在提交…" : "开始下载"}
      </Button>
    </div>
  );
}
