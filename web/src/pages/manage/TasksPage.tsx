import { TableNumberCell, TableNumberHead, TableText } from "@/components/common/TableContent";
import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  AlertCircle,
  CheckCircle2,
  CircleDashed,
  Clock,
  Check,
  ChevronsUpDown,
  Download,
  Eye,
  FileText,
  Hash,
  Info,
  Loader2,
  OctagonX,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  User,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { FilterChip as ResourceFilterChip, type ChipOption } from "@/components/resource/filter-chips";
import { ListFooter } from "@/components/common/ListFooter";
import { PageHeader } from "@/components/common/PageHeader";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ApplyTaggingDialog } from "@/components/manage/ApplyTaggingDialog";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api, downloadFile } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { isAdminRole, type UserOption } from "@/lib/types";
import { cn } from "@/lib/utils";

/* ---------- types ---------- */

interface TaskOwner {
  id: number;
  username: string;
  name: string | null;
}

interface TaskParams {
  import_target?: "resources" | "templates";
  name_prefix?: string;
  series?: string;
  subject?: string;
  platform?: string;
  ratio?: string;
  template_type?: string;
  tags?: string;
  visibility_scope?: string;
  visible_user_ids?: string;
  management_scope?: string;
  manage_user_ids?: string;
  remark_html?: string;
  status?: string;
  owner_id?: number;
  image_count?: number;
  /** 下载任务专属参数 */
  show_id?: number;
  show_name?: string;
  download_type?: string;
  watermark?: string;
  with_fonts?: boolean;
  embed_fonts?: boolean;
  file_size?: number;
  track_code?: string;
  client_ip?: string;
  task_id?: number;
  session_id?: string;
  file_name?: string;
  workflow_state?: string;
  slide_count?: number;
  source_slide_count?: number;
  skipped_pages?: Array<{ page: number; reason: string }>;
  fonts?: string[];
  missing_fonts?: string[];
  preview_status?: string;
  render_stage?: string;
  render_completed?: number;
  render_total?: number;
  target_type?: "resource" | "show";
  target_id?: number;
  target_name?: string;
  target_detail_token?: string;
  target_deleted?: boolean;
  version_id?: number;
  connection_id?: number;
  connection_name?: string;
  model?: string;
  trigger?: string;
}

interface TaskResult {
  total?: number;
  created?: number;
  resource_ids?: number[];
  resource_detail_tokens?: Record<string, string>;
  template_ids?: number[];
  message?: string;
  expired?: boolean;
  target_type?: "resource" | "show";
  target_id?: number;
  connection_id?: number;
  connection_name?: string;
  model?: string;
  suggested_tags?: string[];
  existing_tags?: string[];
  applied_tags?: string[];
  final_tags?: string[];
  tags_applied?: boolean;
  auto_applied?: boolean;
  apply_error?: string;
  skipped_pages?: number;
  page_count?: number;
  departments_created?: number;
  departments_updated?: number;
  departments_deactivated?: number;
  users_created?: number;
  users_updated?: number;
  memberships_added?: number;
  memberships_removed?: number;
  leaders_set?: number;
  skipped_users?: number;
  warnings?: string[];
}

interface Task {
  id: number;
  task_type: string;
  status: string;
  owner_id: number;
  owner: TaskOwner | null;
  progress: number;
  upload_progress: number;
  total: number;
  message: string | null;
  result_data: TaskResult | null;
  error_message: string | null;
  params: TaskParams;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface TaskListResponse {
  items: Task[];
  total: number;
  page: number;
  page_size: number;
}

/**
 * 自适应分页大小：根据表格容器可用高度动态计算每页条数
 *
 * - 用 ResizeObserver 监听容器高度变化（窗口缩放、布局调整时自动更新）
 * - 100ms 防抖，避免高频回调引发频繁 setState
 * - 仅当计算出的值真正变化时才更新 state
 * - 初始返回 0，调用方可结合 `enabled: pageSize > 0` 避免初次渲染时
 *   发出基于占位值的无意义请求
 */
function useAdaptivePageSize(
  containerRef: React.RefObject<HTMLDivElement | null>,
  rowHeight = 49,
  headerHeight = 41,
): number {
  const [pageSize, setPageSize] = React.useState(0);
  // 使用 ref 保存防抖 timer，确保 cleanup 能同时清除 timer 与 ResizeObserver。
  const timerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let lastSize = 0;

    const calc = () => {
      timerRef.current = null;
      const available = el.clientHeight - headerHeight;
      // 减 1 行：为分页控件 / 容器 padding 等留出余量，确保最后一行不需要滚动。
      // Backend caps page_size at 100; a taller viewport must not turn the task
      // list into a 422 response.
      const size = Math.min(100, Math.max(5, Math.floor(available / rowHeight) - 1));
      if (size !== lastSize) {
        lastSize = size;
        setPageSize(size);
      }
    };

    const schedule = () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(calc, 120);
    };

    // Wait for the first layout/font pass before the initial measurement.
    // Calling calc() immediately produced two queries (e.g. 13 then 11) on
    // first render; the observer will still notify us if the size changes.
    schedule();
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    return () => {
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      ro.disconnect();
    };
  }, [containerRef, rowHeight, headerHeight]);

  return pageSize;
}

/* ---------- constants ---------- */

type TaskStatus =
  | "uploading"
  | "pending"
  | "processing"
  | "completed"
  | "failed"
  | "cancelled";

const TASK_TYPE_LABEL: Record<string, string> = {
  batch_split_import: "PPT 上传",
  ai_tagging: "智能标注",
  feishu_sync: "组织架构同步",
};

const importTaskPath = (task: Task) =>
  `${task.params.import_target === "templates" ? "/templates/import" : "/resources/import"}?task_id=${task.id}`;

const STATUS_LABEL: Record<TaskStatus, string> = {
  uploading: "上传中",
  pending: "等待中",
  processing: "处理中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const STATUS_BADGE_VARIANT: Record<
  TaskStatus,
  "default" | "secondary" | "success" | "destructive" | "warning" | "outline" | "soft" | "blue"
> = {
  uploading: "blue",
  pending: "outline",
  processing: "default",
  completed: "success",
  failed: "destructive",
  cancelled: "soft",
};

const SCOPE_LABEL: Record<string, string> = {
  public: "公开",
  partial: "部分",
  private: "私有",
};

const ACTIVE_STATUSES: TaskStatus[] = ["uploading", "pending", "processing"];

const STATUS_FILTERS: { value: "all" | TaskStatus; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "uploading", label: "上传中" },
  { value: "processing", label: "处理中" },
  { value: "pending", label: "等待中" },
  { value: "completed", label: "已完成" },
  { value: "failed", label: "失败" },
  { value: "cancelled", label: "已取消" },
];

const AI_STATUS_FILTERS = STATUS_FILTERS.filter((item) => item.value !== "uploading");
const SYNC_STATUS_FILTERS = STATUS_FILTERS.filter((item) => item.value !== "uploading");

/* ---------- helpers ---------- */

function formatDateTime(dateStr: string | null | undefined): string {
  if (!dateStr) return "-";
  try {
    const date = new Date(dateStr);
    return date.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return dateStr;
  }
}

function formatRelativeTime(dateStr: string): string {
  try {
    const date = new Date(dateStr);
    const now = Date.now();
    const diffMs = now - date.getTime();
    const seconds = Math.floor(diffMs / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (seconds < 60) return "刚刚";
    if (minutes < 60) return `${minutes} 分钟前`;
    if (hours < 24) return `${hours} 小时前`;
    if (days < 30) return `${days} 天前`;
    return date.toLocaleDateString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    return dateStr;
  }
}

function formatDuration(startStr: string, endStr: string | null): string {
  try {
    const start = new Date(startStr).getTime();
    const end = endStr ? new Date(endStr).getTime() : Date.now();
    const diffMs = end - start;
    if (diffMs < 0) return "-";
    const seconds = Math.floor(diffMs / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    if (hours > 0) return `${hours}时${minutes % 60}分`;
    if (minutes > 0) return `${minutes}分${seconds % 60}秒`;
    return `${seconds}秒`;
  } catch {
    return "-";
  }
}

function statusIcon(status: string): React.ReactElement {
  const cls = "h-3.5 w-3.5";
  switch (status) {
    case "uploading":
      return <Upload className={cls} />;
    case "pending":
      return <CircleDashed className={cls} />;
    case "processing":
      return <Loader2 className={cn(cls, "animate-spin")} />;
    case "completed":
      return <CheckCircle2 className={cls} />;
    case "failed":
      return <XCircle className={cls} />;
    case "cancelled":
      return <OctagonX className={cls} />;
    default:
      return <Info className={cls} />;
  }
}

function ownerDisplay(owner: TaskOwner | null, fallbackId: number): string {
  if (!owner) return `#${fallbackId}`;
  return owner.name || owner.username || `#${owner.id}`;
}

/* ---------- Task Row ---------- */

interface TaskRowProps {
  task: Task;
  onOpenDetails: () => void;
  onCancel: (task: Task) => void;
  canManage: boolean;
  showOwner: boolean;
  isAdmin: boolean;
  isSelected: boolean;
  onSelectToggle: () => void;
}

function TaskRow({ task, onOpenDetails, onCancel, canManage, showOwner, isAdmin, isSelected, onSelectToggle }: TaskRowProps) {
  const navigate = useNavigate();
  const status = task.status as TaskStatus;
  const isActive = ACTIVE_STATUSES.includes(status);
  const isCompleted = status === "completed";
  const isFailed = status === "failed";
  const isCancelled = status === "cancelled";

  const percent =
    task.total > 0 ? Math.min(100, Math.round((task.progress / task.total) * 100)) : 0;

  return (
    <>
      <TableRow
        className={cn(
          "cursor-pointer transition-colors",
          (isCompleted || isCancelled) && "opacity-80",
        )}
        onClick={onOpenDetails}
      >
        {isAdmin && (
          <TableCell onClick={(e) => e.stopPropagation()}>
            <Checkbox
              checked={isSelected}
              onCheckedChange={onSelectToggle}
            />
          </TableCell>
        )}

        <TableCell className="font-mono text-xs text-muted-foreground">
          #{task.id}
        </TableCell>

        <TableCell>
          <div className="flex flex-col gap-0.5">
            <TableText
              className="text-sm font-medium"
              text={
                task.task_type === "feishu_sync"
                  ? "组织架构同步"
                  : task.params.series || task.params.name_prefix || TASK_TYPE_LABEL[task.task_type] || task.task_type
              }
            />
            <TableText
              className="text-[11px] text-muted-foreground"
              text={
                task.task_type === "feishu_sync"
                  ? task.params.trigger === "scheduled" ? "定时同步" : "手动同步"
                  : `${TASK_TYPE_LABEL[task.task_type] || task.task_type}${task.params.subject ? ` · ${task.params.subject}` : ""}`
              }
            />
          </div>
        </TableCell>

        <TableCell>
          <Badge
            variant={STATUS_BADGE_VARIANT[status] || "outline"}
            className="gap-1 text-[11px]"
          >
            {statusIcon(status)}
            {STATUS_LABEL[status] || status}
          </Badge>
        </TableCell>

        <TableCell>
          <div className="flex min-w-0 items-center gap-2">
            {task.total > 0 ? (
              <>
                <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all duration-500",
                      isCompleted && "bg-emerald-500",
                      isFailed && "bg-destructive",
                      isCancelled && "bg-muted-foreground/60",
                      !isCompleted && !isFailed && !isCancelled && "bg-primary",
                    )}
                    style={{ width: `${percent}%` }}
                  />
                </div>
                <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                  {task.progress}/{task.total}
                </span>
              </>
            ) : status === "processing" && task.message ? (
              <TableText className="text-xs text-muted-foreground" text={task.message} />
            ) : (
              <span className="text-xs text-muted-foreground">-</span>
            )}
          </div>
        </TableCell>

        {showOwner && (
          <TableCell className="whitespace-nowrap">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <User className="h-3 w-3 shrink-0" />
              <TableText text={ownerDisplay(task.owner, task.owner_id)} />
            </div>
          </TableCell>
        )}

        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
          {formatRelativeTime(task.created_at)}
        </TableCell>

        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Clock className="h-3 w-3" />
            {formatDuration(task.created_at, task.completed_at)}
          </span>
        </TableCell>

        <TableCell>
          <div className="flex items-center gap-1">
            {task.params.session_id && !isCompleted && !isCancelled ? (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 text-xs"
                onClick={(e) => {
                  e.stopPropagation();
                  navigate(importTaskPath(task));
                }}
              >
                <Upload className="h-3.5 w-3.5" />
                继续
              </Button>
            ) : canManage && isActive ? (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={(e) => {
                  e.stopPropagation();
                  onCancel(task);
                }}
              >
                <OctagonX className="h-3.5 w-3.5" />
                停止
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1 text-xs"
              aria-label={`查看任务 #${task.id} 详情`}
              title="查看详情"
              onClick={(event) => {
                event.stopPropagation();
                onOpenDetails();
              }}
            >
              <Eye className="h-3.5 w-3.5" />
              详情
            </Button>
          </div>
        </TableCell>
      </TableRow>
    </>
  );
}

/* ---------- Task Detail Dialog ---------- */

function TaskDetail({ task, onClose, onApplyTagging, onDelete }: { task: Task; onClose: () => void; onApplyTagging?: (task: Task) => void; onDelete?: (task: Task) => void }) {
  const navigate = useNavigate();
  const params = task.params || {};
  const result = task.result_data || {};
  const resourceIds = Array.isArray(result.resource_ids) ? result.resource_ids : [];
  const resourceDetailTokens = result.resource_detail_tokens || {};
  const status = task.status as TaskStatus;
  const isActive = ACTIVE_STATUSES.includes(status);
  const taskTitle = task.task_type === "ai_tagging"
    ? params.target_name || TASK_TYPE_LABEL[task.task_type] || "智能标注"
    : task.task_type === "feishu_sync"
      ? "组织架构同步"
      : params.series || params.name_prefix || TASK_TYPE_LABEL[task.task_type] || task.task_type;
  const percent = task.total > 0
    ? Math.min(100, Math.round((task.progress / task.total) * 100))
    : Math.min(100, Math.max(0, Number(task.upload_progress) || 0));
  const progressTone = status === "failed"
    ? "bg-destructive"
    : status === "cancelled"
      ? "bg-muted-foreground/60"
      : status === "completed"
        ? "bg-emerald-500"
        : "bg-primary";

  const continueImport = () => {
    onClose();
    navigate(importTaskPath(task));
  };

  return (
    <DialogContent className="flex max-h-[min(760px,calc(100vh-2rem))] max-w-3xl flex-col gap-0 overflow-hidden p-0">
      <DialogHeader className="border-b bg-muted/20 px-6 py-5 pr-12 text-left">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className={cn(
              "flex h-10 w-10 shrink-0 items-center justify-center rounded-lg",
              status === "failed" ? "bg-destructive/10 text-destructive" : status === "completed" ? "bg-emerald-500/10 text-emerald-600" : status === "cancelled" ? "bg-muted text-muted-foreground" : "bg-primary/10 text-primary",
            )}>
              {statusIcon(status)}
            </div>
            <div className="min-w-0">
              <DialogTitle className="truncate text-base">{taskTitle}</DialogTitle>
              <DialogDescription className="mt-1 truncate text-xs">
                {TASK_TYPE_LABEL[task.task_type] || "后台任务"} #{task.id} · {formatDateTime(task.created_at)}
              </DialogDescription>
            </div>
          </div>
          <Badge variant={STATUS_BADGE_VARIANT[status] || "outline"} className="shrink-0 gap-1 text-[11px]">
            {statusIcon(status)}
            {STATUS_LABEL[status] || status}
          </Badge>
        </div>
      </DialogHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="space-y-5">
          {(task.total > 0 || task.upload_progress > 0 || task.message) && (
            <section className="rounded-lg border bg-background p-4">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="font-medium">处理进度</span>
                <span className="tabular-nums text-muted-foreground">{percent}%</span>
              </div>
              <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted">
                <div className={cn("h-full rounded-full transition-[width] duration-500", progressTone)} style={{ width: `${percent}%` }} />
              </div>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                <span>{task.total > 0 ? `${task.progress} / ${task.total} ${task.task_type === "ai_tagging" || task.task_type === "feishu_sync" ? "步" : "页"}` : "上传处理中"}</span>
                {task.message && <span className="max-w-full truncate">{task.message}</span>}
              </div>
            </section>
          )}

          <div className="grid gap-4 md:grid-cols-2">
            <DetailCard icon={<Info className="h-3.5 w-3.5" />} title="任务信息">
              <InfoRow label="任务 ID" value={`#${task.id}`} mono />
              <InfoRow label="类型" value={TASK_TYPE_LABEL[task.task_type] || task.task_type} />
              <InfoRow label="提交人" value={ownerDisplay(task.owner, task.owner_id)} />
              <InfoRow label="更新时间" value={formatDateTime(task.updated_at)} />
              {task.completed_at && <InfoRow label="完成时间" value={formatDateTime(task.completed_at)} />}
              <InfoRow label="耗时" value={formatDuration(task.created_at, task.completed_at)} />
            </DetailCard>

            <DetailCard icon={<FileText className="h-3.5 w-3.5" />} title="提交参数">
              {task.task_type === "ai_tagging" && <InfoRow label="标注对象" value={`${params.target_name || (params.target_type === "show" ? `放映 #${params.target_id ?? "-"}` : `素材 #${params.target_id ?? "-"}`)}${params.target_deleted ? "（已删除）" : ""}`} />}
              {task.task_type === "ai_tagging" && params.connection_name && <InfoRow label="模型连接" value={params.connection_name} />}
              {task.task_type === "ai_tagging" && params.model && <InfoRow label="模型" value={params.model} />}
              {task.task_type === "feishu_sync" && <InfoRow label="触发方式" value={params.trigger === "scheduled" ? "定时同步" : "手动同步"} />}
              {params.import_target === "templates" && <InfoRow label="导入目标" value="标准模板" />}
              {params.series && <InfoRow label="系列" value={params.series} />}
              {params.name_prefix && params.import_target !== "templates" && <InfoRow label="名称前缀" value={params.name_prefix} />}
              {params.file_name && <InfoRow label="PPT 文件" value={params.file_name} />}
              {params.workflow_state && <InfoRow label="处理阶段" value={params.workflow_state === "font_check" ? "字体检测" : params.workflow_state === "rendering" ? "图片渲染" : params.workflow_state === "awaiting_confirmation" ? "等待确认导入" : params.workflow_state === "completed" ? "已完成" : params.workflow_state} />}
              {typeof params.slide_count === "number" && <InfoRow label="页数" value={`${params.slide_count} 页`} />}
              {typeof params.source_slide_count === "number" && params.source_slide_count !== params.slide_count && <InfoRow label="原始页数" value={`${params.source_slide_count} 页`} />}
              {typeof params.render_completed === "number" && typeof params.render_total === "number" && <InfoRow label="渲染进度" value={`${params.render_completed} / ${params.render_total} 页`} />}
              {params.subject && <InfoRow label="分类" value={params.subject} />}
              {params.tags && <InfoRow label="标签" value={params.tags} />}
              {params.visibility_scope && <InfoRow label="可见范围" value={SCOPE_LABEL[params.visibility_scope] || params.visibility_scope} />}
              {params.management_scope && <InfoRow label="管理范围" value={SCOPE_LABEL[params.management_scope] || params.management_scope} />}
              {typeof params.image_count === "number" && <InfoRow label="预览图片" value={`${params.image_count} 张`} />}
              {params.remark_html && (
                <div className="mt-3 space-y-1">
                  <div className="text-[11px] font-medium text-muted-foreground">备注</div>
                  <div className="rounded-md border bg-background p-2 text-xs leading-relaxed" dangerouslySetInnerHTML={{ __html: params.remark_html }} />
                </div>
              )}
            </DetailCard>
          </div>

          <DetailCard
            icon={status === "failed" ? <AlertCircle className="h-3.5 w-3.5 text-destructive" /> : <Hash className="h-3.5 w-3.5" />}
            title={status === "failed" ? "失败原因" : "执行结果"}
          >
            {Array.isArray(params.skipped_pages) && params.skipped_pages.length > 0 && (
              <div className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
                <div className="font-medium">以下页面未导入</div>
                <div className="mt-1 space-y-1">
                  {params.skipped_pages.map((item) => (
                    <div key={`${item.page}-${item.reason}`}>第 {item.page} 页：{item.reason}</div>
                  ))}
                </div>
              </div>
            )}
            {status === "failed" && task.error_message ? (
              <div className="whitespace-pre-wrap break-all rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs leading-relaxed text-destructive">{task.error_message}</div>
            ) : status === "completed" ? (
              task.task_type === "feishu_sync" ? (
                <>
                  <InfoRow label="部门新增" value={String(result.departments_created ?? 0)} highlight />
                  <InfoRow label="部门更新" value={String(result.departments_updated ?? 0)} />
                  <InfoRow label="部门停用" value={String(result.departments_deactivated ?? 0)} />
                  <InfoRow label="用户新增" value={String(result.users_created ?? 0)} />
                  <InfoRow label="用户更新" value={String(result.users_updated ?? 0)} />
                  {typeof result.memberships_added === "number" && (
                    <InfoRow label="成员关系新增" value={String(result.memberships_added)} />
                  )}
                  {typeof result.memberships_removed === "number" && (
                    <InfoRow label="成员关系移除" value={String(result.memberships_removed)} />
                  )}
                </>
              ) : task.task_type === "ai_tagging" ? (
                <>
                  <InfoRow label="建议标签" value={result.suggested_tags?.join("、") || "无"} />
                  {result.existing_tags && result.existing_tags.length > 0 && <InfoRow label="已有标签" value={result.existing_tags.join("、")} />}
                  <InfoRow
                    label="写入状态"
                    value={result.tags_applied
                      ? (result.auto_applied ? "已自动写入" : "已写入")
                      : params.target_deleted
                        ? "素材已删除，未写入"
                        : result.apply_error
                          ? "自动写入失败"
                          : "待确认"}
                    highlight={!result.tags_applied}
                  />
                  {result.tags_applied && <InfoRow label="已写入" value={result.applied_tags?.join("、") || "未新增标签"} />}
                  {!result.tags_applied && params.target_deleted && (
                    <p className="mt-3 text-xs text-muted-foreground">目标素材已删除，无法写入标签。</p>
                  )}
                  {!result.tags_applied && !params.target_deleted && result.apply_error && (
                    <p className="mt-3 text-xs text-destructive">{result.apply_error}</p>
                  )}
                  {!result.tags_applied && !params.target_deleted && onApplyTagging && (
                    <Button
                      type="button"
                      className="mt-3 w-full gap-1.5"
                      onClick={() => { onClose(); onApplyTagging(task); }}
                    >
                      <Sparkles className="h-3.5 w-3.5" />应用建议
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <InfoRow label="总页数" value={String(result.total ?? task.total ?? 0)} />
                  <InfoRow label="成功创建" value={String(result.created ?? 0)} highlight />
                  {resourceIds.length > 0 && (
                    <div className="mt-3 space-y-2">
                      <div className="text-[11px] font-medium text-muted-foreground">生成的资源 ID</div>
                      <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
                        {resourceIds.map((id) => {
                          const detailToken = resourceDetailTokens[String(id)];
                          const className = "inline-flex items-center rounded-md border bg-background px-2 py-1 font-mono text-[10px] text-muted-foreground";
                          return detailToken ? (
                            <Link key={id} to={`/resources/${encodeURIComponent(detailToken)}`} onClick={onClose} className={`${className} text-primary hover:border-primary/50 hover:underline`} title={`打开资源 #${id} 的单页详情`}>#{id}</Link>
                          ) : (
                            <span key={id} className={className}>#{id}</span>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              )
            ) : status === "cancelled" ? (
              <div className="text-xs text-muted-foreground">任务已被取消</div>
            ) : isActive ? (
              <div className="text-xs text-muted-foreground">任务正在处理，完成后会显示生成的资源。</div>
            ) : (
              <div className="text-xs text-muted-foreground">暂无结果</div>
            )}
          </DetailCard>
        </div>
      </div>

      <DialogFooter className="border-t bg-muted/20 px-6 py-4">
        {onDelete && (
          <Button
            type="button"
            variant="ghost"
            className="mr-auto gap-1.5 text-destructive hover:text-destructive"
            onClick={() => onDelete(task)}
          >
            <Trash2 className="h-3.5 w-3.5" />
            删除任务
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
        {isActive && params.session_id && (
          <Button type="button" className="gap-1.5" onClick={continueImport}>
            <Upload className="h-3.5 w-3.5" />继续维护导入
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  );
}

function DeleteTaskConfirm({ task, onClose, onDeleted }: { task: Task | null; onClose: () => void; onDeleted?: () => void }) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (taskId: number) => api(`/api/admin/tasks/${taskId}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.success("任务记录已删除");
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      onClose();
      onDeleted?.();
    },
    onError: (err: Error) => toast.error(err.message || "删除任务失败"),
  });
  return (
    <ConfirmDialog
      open={!!task}
      onOpenChange={(open) => { if (!open && !mutation.isPending) onClose(); }}
      title="删除任务记录"
      description={
        <>
          确定删除任务 #{task?.id ?? ""} 吗？未完成的任务会停止并清理临时文件；已导入的素材不受影响。
        </>
      }
      confirmLabel="删除任务"
      destructive
      loading={mutation.isPending}
      onConfirm={() => task && mutation.mutate(task.id)}
    />
  );
}

function DetailCard({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border bg-card p-3 shadow-sm">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-foreground">
        {icon}
        {title}
      </div>
      <div className="space-y-1.5">{children}</div>
    </div>
  );
}

function InfoRow({
  label,
  value,
  mono,
  highlight,
}: {
  label: string;
  value: string;
  mono?: boolean;
  highlight?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3 text-xs">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span
        className={cn(
          "max-w-[65%] break-all text-right",
          mono && "font-mono",
          highlight && "font-semibold text-primary",
        )}
      >
        {value}
      </span>
    </div>
  );
}

/* ---------- Status Chips ---------- */

interface UserOptionsResponse {
  users: UserOption[];
}

function TaskOwnerFilter({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const [input, setInput] = React.useState("");
  const [search, setSearch] = React.useState("");
  const selectedId = /^\d+$/.test(value) ? Number(value) : null;

  React.useEffect(() => {
    const timer = window.setTimeout(() => setSearch(input.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [input]);

  const { data, isFetching } = useQuery({
    queryKey: ["users", "options", "task-owner", search, selectedId],
    queryFn: () => api<UserOptionsResponse>("/api/users/options", {
      params: {
        search: search || undefined,
        ids: selectedId ? String(selectedId) : undefined,
        limit: 100,
      },
    }),
    enabled: open || selectedId != null,
    staleTime: 60_000,
  });

  const users = data?.users ?? [];
  const selectedUser = users.find((user) => user.id === selectedId);
  const summary = value === "self"
    ? "仅自己"
    : value === "all"
      ? "全部用户"
      : selectedUser
        ? selectedUser.name || selectedUser.username
        : "指定用户";

  const choose = (nextValue: string) => {
    onChange(nextValue);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "group inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-3 text-sm transition hover:border-foreground/30 hover:bg-accent",
            value !== "all" && "border-foreground/25 bg-primary-weak",
          )}
          aria-expanded={open}
          aria-label="按提交人筛选"
        >
          <span className={cn("text-muted-foreground", value !== "all" && "text-foreground")}>提交人</span>
          <span className="max-w-36 truncate font-medium">{summary}</span>
          <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0" align="start">
        <Command shouldFilter={false}>
          <CommandInput
            value={input}
            onValueChange={setInput}
            placeholder="输入姓名或用户名搜索"
          />
          <CommandList>
            <CommandItem value="all" onSelect={() => choose("all")}>
              <Check className={cn("h-4 w-4", value === "all" ? "opacity-100" : "opacity-0")} />
              <span>全部用户</span>
            </CommandItem>
            <CommandItem value="self" onSelect={() => choose("self")}>
              <Check className={cn("h-4 w-4", value === "self" ? "opacity-100" : "opacity-0")} />
              <span>仅自己</span>
            </CommandItem>
            <div className="my-1 border-t" />
            {isFetching && users.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-5 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />加载用户…
              </div>
            ) : users.length === 0 ? (
              <CommandEmpty>没有匹配的用户</CommandEmpty>
            ) : (
              users.map((user) => (
                <CommandItem
                  key={user.id}
                  value={String(user.id)}
                  onSelect={() => choose(String(user.id))}
                >
                  <Check className={cn("h-4 w-4", user.id === selectedId ? "opacity-100" : "opacity-0")} />
                  <span className="truncate">{user.name || user.username}</span>
                  <span className="ml-auto truncate text-xs text-muted-foreground">@{user.username}</span>
                </CommandItem>
              ))
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function TaskFilterBar({
  isAdmin,
  ownerFilter,
  onOwnerFilterChange,
  filter,
  onFilterChange,
  searchInput,
  onSearchInputChange,
  searchPlaceholder,
  statuses,
  selectedCount,
  onBulkDelete,
  bulkDeletePending,
  onBulkApply,
  bulkApplyDisabled,
  bulkApplyPending,
  onApplyAllPending,
}: {
  isAdmin: boolean;
  ownerFilter: string;
  onOwnerFilterChange: (value: string) => void;
  filter: "all" | TaskStatus;
  onFilterChange: (value: "all" | TaskStatus) => void;
  searchInput: string;
  onSearchInputChange: (value: string) => void;
  searchPlaceholder: string;
  statuses?: { value: "all" | TaskStatus; label: string }[];
  selectedCount: number;
  onBulkDelete?: () => void;
  bulkDeletePending?: boolean;
  onBulkApply?: () => void;
  bulkApplyDisabled?: boolean;
  bulkApplyPending?: boolean;
  onApplyAllPending?: () => void;
}) {
  const statusOptions: ChipOption[] = statuses ?? STATUS_FILTERS;

  return (
    <div className="page-toolbar">
      <div className="relative min-w-[220px] flex-1 sm:flex-none">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={searchInput}
          onChange={(event) => onSearchInputChange(event.target.value)}
          placeholder={searchPlaceholder}
          className={cn(
            "h-8 w-full bg-background pl-7 pr-3 text-sm shadow-sm sm:w-64",
            searchInput.trim() && "border-primary/40 bg-primary/5",
          )}
        />
      </div>

      <ResourceFilterChip
        label="状态"
        options={statusOptions}
        value={filter}
        onChange={(value) => onFilterChange(value as "all" | TaskStatus)}
        baseValue="all"
      />

      {isAdmin && (
        <TaskOwnerFilter value={ownerFilter} onChange={onOwnerFilterChange} />
      )}

      {isAdmin && onBulkDelete && (
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {onBulkApply && (
            <Button
              variant="outline"
              size="sm"
              disabled={selectedCount === 0 || !!bulkApplyDisabled || !!bulkApplyPending}
              onClick={onBulkApply}
              className="h-8 gap-1.5 px-3 text-sm"
            >
              <Sparkles className="h-3.5 w-3.5" />
              应用选中{selectedCount ? `（${selectedCount}）` : ""}
            </Button>
          )}
          {onApplyAllPending && (
            <Button
              variant="outline"
              size="sm"
              disabled={!!bulkApplyPending}
              onClick={onApplyAllPending}
              className="h-8 gap-1.5 px-3 text-sm"
            >
              <Check className="h-3.5 w-3.5" />
              应用全部待确认
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={selectedCount === 0 || bulkDeletePending}
            onClick={onBulkDelete}
            className="h-8 gap-1.5 px-3 text-sm text-destructive hover:text-destructive"
          >
            <Trash2 className="h-3.5 w-3.5" />
            删除选中{selectedCount ? `（${selectedCount}）` : ""}
          </Button>
        </div>
      )}
    </div>
  );
}

/* ---------- Pagination ---------- */

/* ---------- Main component ---------- */

export default function TasksPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get("tab");
  const { user } = useAuth();
  const canManage = isAdminRole(user?.role);
  const tab: "uploads" | "downloads" | "tagging" | "sync" =
    rawTab === "uploads"
      ? "uploads"
      : rawTab === "tagging"
        ? "tagging"
        : rawTab === "sync" && canManage
          ? "sync"
          : "downloads";
  const title = "任务管理";

  const handleTabChange = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value === "uploads") {
      next.set("tab", "uploads");
    } else if (value === "tagging") {
      next.set("tab", "tagging");
    } else if (value === "sync") {
      next.set("tab", "sync");
    } else {
      next.delete("tab");
    }
    setSearchParams(next, { replace: true });
  };

  return (
    <div className="page-shell">
      <PageHeader
        title={title}
        titleExtra={
          <Badge variant="secondary" className="rounded-md px-2 text-[11px]">
            {canManage ? "可维护" : "只读"}
          </Badge>
        }
        description="查看上传、下载、智能标注和组织架构同步任务，按状态、提交人或关键词快速筛选。"
      />

      <Tabs value={tab} onValueChange={handleTabChange} className="flex min-h-0 flex-1 flex-col">
        <TabsList className="w-fit border bg-muted/40">
          <TabsTrigger value="downloads" className="gap-1.5">
            <Download className="h-3.5 w-3.5" />
            下载任务
          </TabsTrigger>
          <TabsTrigger value="uploads" className="gap-1.5">
            <Upload className="h-3.5 w-3.5" />
            上传任务
          </TabsTrigger>
          <TabsTrigger value="tagging" className="gap-1.5">
            <Sparkles className="h-3.5 w-3.5" />
            标注任务
          </TabsTrigger>
          {canManage && (
            <TabsTrigger value="sync" className="gap-1.5">
              <RefreshCw className="h-3.5 w-3.5" />
              同步任务
            </TabsTrigger>
          )}
        </TabsList>
        <TabsContent
          value="downloads"
          className="mt-3 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
        >
          <DownloadTasksTab canManage={canManage} />
        </TabsContent>
        <TabsContent
          value="uploads"
          className="mt-3 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
        >
          <UploadTasksTab canManage={canManage} />
        </TabsContent>
        <TabsContent
          value="tagging"
          className="mt-3 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
        >
          <TaggingTasksTab canManage={canManage} />
        </TabsContent>
        {canManage && (
          <TabsContent
            value="sync"
            className="mt-3 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
          >
            <SyncTasksTab canManage={canManage} />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}

/* ---------- Upload Tasks Tab ---------- */

function UploadTasksTab({ canManage }: { canManage: boolean }) {
  const queryClient = useQueryClient();
  const { user } = useAuth();

  const [cancelTarget, setCancelTarget] = React.useState<Task | null>(null);
  const [bulkDeleteOpen, setBulkDeleteOpen] = React.useState(false);
  const [detailTask, setDetailTask] = React.useState<Task | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<Task | null>(null);
  const [filter, setFilter] = React.useState<"all" | TaskStatus>("all");
  const [selected, setSelected] = React.useState<Set<number>>(new Set());
  // 用户维度筛选："all" = 所有用户；"self" = 仅自己；其他为某个用户 id 的字符串形式
  const [ownerFilter, setOwnerFilter] = React.useState<string>("all");
  const [searchInput, setSearchInput] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [page, setPage] = React.useState(1);

  // 表格容器引用 + 自适应分页大小（根据可用高度动态计算）
  const listContainerRef = React.useRef<HTMLDivElement | null>(null);
  const pageSize = useAdaptivePageSize(listContainerRef);

  const isAdmin = canManage;
  const currentUserId = user?.id ?? null;

  // 动态计算向后端传递的 owner_id（仅管理员能传，非管理员后端会忽略）
  const ownerIdParam = React.useMemo<number | undefined>(() => {
    if (!isAdmin) return undefined;
    if (ownerFilter === "all") return undefined;
    if (ownerFilter === "self") return currentUserId ?? undefined;
    const n = Number(ownerFilter);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }, [isAdmin, ownerFilter, currentUserId]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // 筛选/搜索/用户/分页大小变化时重置页码（避免越界）
  React.useEffect(() => {
    setPage(1);
  }, [filter, ownerIdParam, search, pageSize]);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["tasks", "upload", ownerIdParam ?? "all", filter, search, page, pageSize],
    queryFn: async () => {
      const params: Record<string, string | number> = {
        task_type: "batch_split_import",
        page,
        page_size: pageSize,
      };
      if (ownerIdParam != null) params.owner_id = ownerIdParam;
      if (filter !== "all") params.status = filter;
      if (search) params.search = search;
      return api<TaskListResponse>("/api/tasks", { params });
    },
    // pageSize 首次完成测量前不发起请求，避免无意义的占位查询
    enabled: pageSize > 0,
    refetchInterval: (query) => {
      const list = query.state.data?.items ?? [];
      const hasActive = list.some((t) => ACTIVE_STATUSES.includes(t.status as TaskStatus));
      return hasActive ? 3000 : 15000;
    },
    refetchOnWindowFocus: true,
    placeholderData: (prev) => prev,
  });

  // 容器尚未测量完成时（pageSize=0），视为加载态
  const isMeasuring = pageSize === 0;

  const tasks = data?.items ?? [];
  const total = data?.total ?? tasks.length;
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));

  const filteredIds = React.useMemo(() => tasks.map((t) => t.id), [tasks]);
  const allSelected = filteredIds.length > 0 && filteredIds.every((id) => selected.has(id));
  const someSelected = filteredIds.some((id) => selected.has(id)) && !allSelected;

  const toggleOne = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) filteredIds.forEach((id) => next.delete(id));
      else filteredIds.forEach((id) => next.add(id));
      return next;
    });
  };

  const cancelMutation = useMutation({
    mutationFn: async (taskId: number) =>
      api(`/api/tasks/${taskId}/cancel`, { method: "POST" }),
    onSuccess: () => {
      toast.success("任务已取消");
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      setCancelTarget(null);
    },
    onError: (err: Error) => toast.error(err.message || "取消失败"),
  });

  const bulkDelMut = useMutation({
    mutationFn: async (ids: number[]) =>
      api<{ deleted: number }>("/api/admin/tasks/bulk-delete", {
        method: "POST",
        json: { task_ids: ids },
      }),
    onSuccess: (data) => {
      toast.success(`已删除 ${data.deleted} 个任务`);
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (err: Error) => toast.error(err.message || "批量删除失败"),
  });

  // 管理员视角展示提交人列
  const showOwner = canManage;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <TaskFilterBar
        isAdmin={isAdmin}
        ownerFilter={ownerFilter}
        onOwnerFilterChange={setOwnerFilter}
        filter={filter}
        onFilterChange={setFilter}
        searchInput={searchInput}
        onSearchInputChange={setSearchInput}
        searchPlaceholder="搜索系列、文件名或主体"
        selectedCount={selected.size}
        bulkDeletePending={bulkDelMut.isPending}
        onBulkDelete={() => {
          setBulkDeleteOpen(true);
        }}
      />

      {/* 内容区 */}
      <div ref={listContainerRef} className="surface min-h-0 flex-1 overflow-auto">
        {isMeasuring || isLoading ? (
          <div className="flex items-center justify-center py-16 text-muted-foreground">
            <Loader2 className="mr-2 h-5 w-5 animate-spin" /> 加载中…
          </div>
        ) : isError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            加载失败：{(error as Error)?.message || "未知错误"}
          </div>
        ) : tasks.length === 0 ? (
          <div className="rounded-md border border-dashed py-16 text-center text-sm text-muted-foreground">
            {search
              ? `没有匹配“${search}”的上传任务`
              : filter === "all"
                ? "暂无上传任务"
                : `无${STATUS_LABEL[filter as TaskStatus] || ""}的上传任务`}
          </div>
        ) : (
          <div className="overflow-hidden">
            <Table className="min-w-[1160px]">
              <TableHeader>
                <TableRow className="bg-muted/30 hover:bg-muted/30">
                  {isAdmin && (
                    <TableHead className="w-10">
                      <Checkbox
                        checked={allSelected || (someSelected ? "indeterminate" : false)}
                        onCheckedChange={toggleAll}
                        disabled={filteredIds.length === 0}
                      />
                    </TableHead>
                  )}
                  <TableHead className="w-20">ID</TableHead>
                  <TableHead>任务</TableHead>
                  <TableHead className="w-28">状态</TableHead>
                  <TableHead className="w-48">进度</TableHead>
                  {showOwner && <TableHead className="w-32">提交人</TableHead>}
                  <TableNumberHead className="w-28">提交时间</TableNumberHead>
                  <TableNumberHead className="w-24">耗时</TableNumberHead>
                  <TableHead className="w-40">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tasks.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    onOpenDetails={() => setDetailTask(task)}
                    onCancel={setCancelTarget}
                    canManage={canManage}
                    showOwner={showOwner}
                    isAdmin={isAdmin}
                    isSelected={selected.has(task.id)}
                    onSelectToggle={() => toggleOne(task.id)}
                  />
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      {/* 分页 */}
      <ListFooter
        page={page}
        pageSize={pageSize}
        total={!isLoading && !isError ? total : 0}
        onPageChange={setPage}
        loading={isLoading}
        reserve
      />

      <Dialog
        open={!!detailTask}
        onOpenChange={(open) => {
          if (!open) setDetailTask(null);
        }}
      >
        {detailTask && <TaskDetail task={detailTask} onClose={() => setDetailTask(null)} onDelete={canManage ? (task) => { setDetailTask(null); setDeleteTarget(task); } : undefined} />}
      </Dialog>

      <DeleteTaskConfirm task={deleteTarget} onClose={() => setDeleteTarget(null)} onDeleted={() => setDetailTask(null)} />

      {/* 停止确认对话框 */}
      <Dialog
        open={!!cancelTarget}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>确认停止任务</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            确定要停止任务
            <span className="mx-1 font-semibold text-foreground">
              #{cancelTarget?.id}
              {cancelTarget?.params.name_prefix ? ` · ${cancelTarget.params.name_prefix}` : ""}
            </span>
            吗？此操作不可撤销。
          </p>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setCancelTarget(null)}
              disabled={cancelMutation.isPending}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              onClick={() => cancelTarget && cancelMutation.mutate(cancelTarget.id)}
              disabled={cancelMutation.isPending}
            >
              {cancelMutation.isPending && (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              )}
              确认停止
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={bulkDeleteOpen}
        onOpenChange={setBulkDeleteOpen}
        title="批量删除任务记录"
        description={`确定删除选中的 ${selected.size} 条任务记录吗？未完成的任务将停止，临时文件会清理；已导入的素材不受影响。`}
        confirmLabel="删除记录"
        destructive
        loading={bulkDelMut.isPending}
        onConfirm={() => {
          bulkDelMut.mutate(Array.from(selected), { onSuccess: () => setBulkDeleteOpen(false) });
        }}
      />
    </div>
  );
}

/* ---------- Feishu Sync Tasks Tab ---------- */

function SyncTasksTab({ canManage }: { canManage: boolean }) {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [cancelTarget, setCancelTarget] = React.useState<Task | null>(null);
  const [bulkDeleteOpen, setBulkDeleteOpen] = React.useState(false);
  const [detailTask, setDetailTask] = React.useState<Task | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<Task | null>(null);
  const [filter, setFilter] = React.useState<"all" | TaskStatus>("all");
  const [selected, setSelected] = React.useState<Set<number>>(new Set());
  const [ownerFilter, setOwnerFilter] = React.useState<string>("all");
  const [searchInput, setSearchInput] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [page, setPage] = React.useState(1);
  const listContainerRef = React.useRef<HTMLDivElement | null>(null);
  const pageSize = useAdaptivePageSize(listContainerRef);

  const isAdmin = canManage;
  const currentUserId = user?.id ?? null;
  const ownerIdParam = React.useMemo<number | undefined>(() => {
    if (!isAdmin) return undefined;
    if (ownerFilter === "all") return undefined;
    if (ownerFilter === "self") return currentUserId ?? undefined;
    const value = Number(ownerFilter);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }, [isAdmin, ownerFilter, currentUserId]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  React.useEffect(() => {
    setPage(1);
  }, [filter, ownerIdParam, search, pageSize]);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["tasks", "feishu-sync", ownerIdParam ?? "all", filter, search, page, pageSize],
    queryFn: async () => {
      const params: Record<string, string | number> = {
        task_type: "feishu_sync",
        page,
        page_size: pageSize,
      };
      if (ownerIdParam != null) params.owner_id = ownerIdParam;
      if (filter !== "all") params.status = filter;
      if (search) params.search = search;
      return api<TaskListResponse>("/api/tasks", { params });
    },
    enabled: pageSize > 0,
    refetchInterval: (query) => {
      const list = query.state.data?.items ?? [];
      const hasActive = list.some((task) => ACTIVE_STATUSES.includes(task.status as TaskStatus));
      return hasActive ? 3000 : 15000;
    },
    refetchOnWindowFocus: true,
    placeholderData: (prev) => prev,
  });

  const isMeasuring = pageSize === 0;
  const tasks = data?.items ?? [];
  const total = data?.total ?? tasks.length;
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  const filteredIds = React.useMemo(() => tasks.map((task) => task.id), [tasks]);
  const allSelected = filteredIds.length > 0 && filteredIds.every((id) => selected.has(id));
  const someSelected = filteredIds.some((id) => selected.has(id)) && !allSelected;

  const toggleOne = (id: number) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = () => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (allSelected) filteredIds.forEach((id) => next.delete(id));
      else filteredIds.forEach((id) => next.add(id));
      return next;
    });
  };

  const syncMutation = useMutation({
    mutationFn: async () => api<{ task_id: number }>("/api/tasks/feishu-sync", { method: "POST" }),
    onSuccess: (result) => {
      toast.success(`同步任务已提交（#${result.task_id}）`);
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (err: Error) => toast.error(err.message || "提交同步任务失败"),
  });

  const cancelMutation = useMutation({
    mutationFn: async (taskId: number) => api(`/api/tasks/${taskId}/cancel`, { method: "POST" }),
    onSuccess: () => {
      toast.success("任务已取消");
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      setCancelTarget(null);
    },
    onError: (err: Error) => toast.error(err.message || "取消失败"),
  });

  const bulkDelMut = useMutation({
    mutationFn: async (ids: number[]) =>
      api<{ deleted: number }>("/api/admin/tasks/bulk-delete", { method: "POST", json: { task_ids: ids } }),
    onSuccess: (result) => {
      toast.success(`已删除 ${result.deleted} 个任务`);
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (err: Error) => toast.error(err.message || "批量删除失败"),
  });

  const showOwner = canManage;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">飞书组织架构同步</p>
        <Button
          size="sm"
          className="h-8 gap-1.5"
          disabled={syncMutation.isPending}
          onClick={() => syncMutation.mutate()}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", syncMutation.isPending && "animate-spin")} />
          {syncMutation.isPending ? "提交中…" : "立即同步"}
        </Button>
      </div>

      <TaskFilterBar
        isAdmin={isAdmin}
        ownerFilter={ownerFilter}
        onOwnerFilterChange={setOwnerFilter}
        filter={filter}
        onFilterChange={setFilter}
        searchInput={searchInput}
        onSearchInputChange={setSearchInput}
        searchPlaceholder="搜索同步结果"
        statuses={SYNC_STATUS_FILTERS}
        selectedCount={selected.size}
        bulkDeletePending={bulkDelMut.isPending}
        onBulkDelete={() => setBulkDeleteOpen(true)}
      />

      <div ref={listContainerRef} className="surface min-h-0 flex-1 overflow-auto">
        {isMeasuring || isLoading ? (
          <div className="flex items-center justify-center py-16 text-muted-foreground">
            <Loader2 className="mr-2 h-5 w-5 animate-spin" /> 加载中…
          </div>
        ) : isError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            加载失败：{(error as Error)?.message || "未知错误"}
          </div>
        ) : tasks.length === 0 ? (
          <div className="rounded-md border border-dashed py-16 text-center text-sm text-muted-foreground">
            {search
              ? `没有匹配“${search}”的同步任务`
              : filter === "all"
                ? "暂无组织架构同步任务"
                : `无${STATUS_LABEL[filter as TaskStatus] || ""}的同步任务`}
          </div>
        ) : (
          <div className="overflow-hidden">
            <Table className="min-w-[1160px]">
              <TableHeader>
                <TableRow className="bg-muted/30 hover:bg-muted/30">
                  {isAdmin && (
                    <TableHead className="w-10">
                      <Checkbox
                        checked={allSelected || (someSelected ? "indeterminate" : false)}
                        onCheckedChange={toggleAll}
                        disabled={filteredIds.length === 0}
                      />
                    </TableHead>
                  )}
                  <TableHead className="w-20">ID</TableHead>
                  <TableHead>任务</TableHead>
                  <TableHead className="w-28">状态</TableHead>
                  <TableHead className="w-48">进度</TableHead>
                  {showOwner && <TableHead className="w-32">提交人</TableHead>}
                  <TableNumberHead className="w-28">提交时间</TableNumberHead>
                  <TableNumberHead className="w-24">耗时</TableNumberHead>
                  <TableHead className="w-40">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tasks.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    onOpenDetails={() => setDetailTask(task)}
                    onCancel={setCancelTarget}
                    canManage={canManage}
                    showOwner={showOwner}
                    isAdmin={isAdmin}
                    isSelected={selected.has(task.id)}
                    onSelectToggle={() => toggleOne(task.id)}
                  />
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      <ListFooter
        page={page}
        pageSize={pageSize}
        total={!isLoading && !isError ? total : 0}
        onPageChange={setPage}
        loading={isLoading}
        reserve
      />

      <Dialog
        open={!!detailTask}
        onOpenChange={(open) => {
          if (!open) setDetailTask(null);
        }}
      >
        {detailTask && (
          <TaskDetail
            task={detailTask}
            onClose={() => setDetailTask(null)}
            onDelete={canManage ? (task) => { setDetailTask(null); setDeleteTarget(task); } : undefined}
          />
        )}
      </Dialog>

      <DeleteTaskConfirm task={deleteTarget} onClose={() => setDeleteTarget(null)} onDeleted={() => setDetailTask(null)} />

      <Dialog
        open={!!cancelTarget}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>确认停止任务</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            确定要停止同步任务 <span className="font-semibold text-foreground">#{cancelTarget?.id}</span> 吗？
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelTarget(null)} disabled={cancelMutation.isPending}>
              取消
            </Button>
            <Button
              variant="destructive"
              onClick={() => cancelTarget && cancelMutation.mutate(cancelTarget.id)}
              disabled={cancelMutation.isPending}
            >
              {cancelMutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              确认停止
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={bulkDeleteOpen}
        onOpenChange={setBulkDeleteOpen}
        title="批量删除任务记录"
        description={`确定删除选中的 ${selected.size} 条同步任务记录吗？`}
        confirmLabel="删除记录"
        destructive
        loading={bulkDelMut.isPending}
        onConfirm={() => {
          bulkDelMut.mutate(Array.from(selected), { onSuccess: () => setBulkDeleteOpen(false) });
        }}
      />
    </div>
  );
}

/* ---------- Tagging Tasks Tab ---------- */

function AiTaggingRow({
  task,
  onOpenDetails,
  onCancel,
  onDismiss,
  onApply,
  canManage,
  showOwner,
  isAdmin,
  isSelected,
  onSelectToggle,
}: {
  task: Task;
  onOpenDetails: () => void;
  onCancel: (task: Task) => void;
  onDismiss: (task: Task) => void;
  onApply: (task: Task) => void;
  canManage: boolean;
  showOwner: boolean;
  isAdmin: boolean;
  isSelected: boolean;
  onSelectToggle: () => void;
}) {
  const status = task.status as TaskStatus;
  const isActive = ACTIVE_STATUSES.includes(status);
  const isCompleted = status === "completed";
  const isFailed = status === "failed";
  const isCancelled = status === "cancelled";
  const result = task.result_data ?? {};
  const suggestions = result.suggested_tags ?? [];
  const applied = !!result.tags_applied;
  const applyError = result.apply_error;
  const targetName = task.params.target_name || `素材 #${task.params.target_id ?? "—"}`;
  const targetLinkable = !!task.params.target_detail_token && !task.params.target_deleted;

  return (
    <TableRow
      className={cn("cursor-pointer transition-colors", (isCompleted || isCancelled) && "opacity-80")}
      onClick={onOpenDetails}
    >
      {isAdmin && (
        <TableCell onClick={(event) => event.stopPropagation()}>
          <Checkbox checked={isSelected} onCheckedChange={onSelectToggle} />
        </TableCell>
      )}
      <TableCell className="font-mono text-xs text-muted-foreground">#{task.id}</TableCell>
      <TableCell>
        <div className="flex min-w-0 flex-col gap-0.5">
          {targetLinkable ? (
            <Link
              to={`/resources/${encodeURIComponent(task.params.target_detail_token!)}`}
              onClick={(event) => event.stopPropagation()}
              className="block truncate text-sm font-medium text-primary hover:underline"
              title={targetName}
            >
              {targetName}
            </Link>
          ) : (
            <span className={cn("block truncate text-sm font-medium", task.params.target_deleted && "text-muted-foreground line-through")} title={targetName}>
              {targetName}
            </span>
          )}
          <span className="block truncate text-[11px] text-muted-foreground">
            {TASK_TYPE_LABEL[task.task_type] || "智能标注"}
            {task.params.target_deleted ? " · 素材已删除" : task.params.version_id ? ` · 版本 #${task.params.version_id}` : ""}
          </span>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex min-w-0 flex-col gap-0.5 text-xs">
          <TableText text={task.params.connection_name || "默认模型"} />
          {task.params.model && <span className="truncate text-[11px] text-muted-foreground">{task.params.model}</span>}
        </div>
      </TableCell>
      <TableCell>
        <Badge variant={STATUS_BADGE_VARIANT[status] || "outline"} className="gap-1 text-[11px]">
          {statusIcon(status)}
          {STATUS_LABEL[status] || status}
        </Badge>
      </TableCell>
      <TableCell>
        {isCompleted ? (
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {suggestions.length > 0 ? suggestions.slice(0, 3).map((tag) => (
                <Badge key={tag} variant="outline" className="px-1.5 py-0 text-[10px]">{tag}</Badge>
              )) : <span className="text-xs text-muted-foreground">无建议标签</span>}
              {suggestions.length > 3 && <span className="text-[10px] text-muted-foreground">+{suggestions.length - 3}</span>}
            </div>
            <span className={cn(
              "text-[11px]",
              applied ? "text-emerald-600" : applyError || task.params.target_deleted ? "text-destructive" : "text-muted-foreground",
            )} title={!applied ? applyError : undefined}>
              {applied
                ? `${result.auto_applied ? "已自动写入" : "已写入"}${result.applied_tags?.length ? ` ${result.applied_tags.length} 个` : ""}`
                : task.params.target_deleted
                  ? "素材已删除，未写入"
                  : applyError
                    ? "自动写入失败，可重试"
                    : "待确认"}
            </span>
          </div>
        ) : isFailed ? (
          <TableText className="max-w-[260px] text-xs text-destructive" text={task.error_message || task.message || "智能标注失败"} />
        ) : isActive ? (
          <TableText className="max-w-[260px] text-xs text-muted-foreground" text={task.message || (status === "processing" ? "正在请求视觉模型…" : "等待智能标注…")} />
        ) : (
          <span className="text-xs text-muted-foreground">任务已取消</span>
        )}
      </TableCell>
      {showOwner && (
        <TableCell className="whitespace-nowrap">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <User className="h-3 w-3 shrink-0" />
            <TableText text={ownerDisplay(task.owner, task.owner_id)} />
          </div>
        </TableCell>
      )}
      <TableNumberCell className="text-xs text-muted-foreground">{formatRelativeTime(task.created_at)}</TableNumberCell>
      <TableNumberCell className="text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1"><Clock className="h-3 w-3" />{formatDuration(task.created_at, task.completed_at)}</span>
      </TableNumberCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-1">
          {isCompleted && !applied && !task.params.target_deleted && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={(event) => { event.stopPropagation(); onApply(task); }}
            >
              <Sparkles className="h-3.5 w-3.5" />应用建议
            </Button>
          )}
          {isFailed && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs text-muted-foreground"
              onClick={(event) => { event.stopPropagation(); onDismiss(task); }}
            >
              <XCircle className="h-3.5 w-3.5" />忽略
            </Button>
          )}
          {canManage && isActive && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={(event) => { event.stopPropagation(); onCancel(task); }}
            >
              <OctagonX className="h-3.5 w-3.5" />停止
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            aria-label={`查看任务 #${task.id} 详情`}
            title="查看详情"
            onClick={(event) => { event.stopPropagation(); onOpenDetails(); }}
          >
            <Eye className="h-3.5 w-3.5" />详情
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}

function TaggingTasksTab({ canManage }: { canManage: boolean }) {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [filter, setFilter] = React.useState<"all" | TaskStatus>("all");
  const [selected, setSelected] = React.useState<Set<number>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = React.useState(false);
  const [detailTask, setDetailTask] = React.useState<Task | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<Task | null>(null);
  const [cancelTarget, setCancelTarget] = React.useState<Task | null>(null);
  const [dismissTarget, setDismissTarget] = React.useState<Task | null>(null);
  const [applyTaskId, setApplyTaskId] = React.useState<number | null>(null);
  const [bulkApplyOpen, setBulkApplyOpen] = React.useState(false);
  const [applyAllOpen, setApplyAllOpen] = React.useState(false);
  const [ownerFilter, setOwnerFilter] = React.useState<string>("all");
  const [searchInput, setSearchInput] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [page, setPage] = React.useState(1);
  const listContainerRef = React.useRef<HTMLDivElement | null>(null);
  const pageSize = useAdaptivePageSize(listContainerRef, 64);

  const isAdmin = canManage;
  const currentUserId = user?.id ?? null;
  const ownerIdParam = React.useMemo<number | undefined>(() => {
    if (!isAdmin || ownerFilter === "all") return undefined;
    if (ownerFilter === "self") return currentUserId ?? undefined;
    const parsed = Number(ownerFilter);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }, [currentUserId, isAdmin, ownerFilter]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);
  React.useEffect(() => { setPage(1); }, [filter, ownerIdParam, search, pageSize]);
  React.useEffect(() => { setSelected(new Set()); }, [filter, ownerIdParam, search]);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["tasks", "tagging", ownerIdParam ?? "all", filter, search, page, pageSize],
    queryFn: () => {
      const params: Record<string, string | number> = { task_type: "ai_tagging", page, page_size: pageSize };
      if (ownerIdParam != null) params.owner_id = ownerIdParam;
      if (filter !== "all") params.status = filter;
      if (search) params.search = search;
      return api<TaskListResponse>("/api/tasks", { params });
    },
    enabled: pageSize > 0,
    refetchInterval: (query) => {
      const list = query.state.data?.items ?? [];
      return list.some((task) => ACTIVE_STATUSES.includes(task.status as TaskStatus)) ? 3000 : 15000;
    },
    refetchOnWindowFocus: true,
    placeholderData: (prev) => prev,
  });

  const isMeasuring = pageSize === 0;
  const tasks = data?.items ?? [];
  const total = data?.total ?? tasks.length;
  const filteredIds = React.useMemo(() => tasks.map((task) => task.id), [tasks]);
  const allSelected = filteredIds.length > 0 && filteredIds.every((id) => selected.has(id));
  const someSelected = filteredIds.some((id) => selected.has(id)) && !allSelected;
  const selectedApplicableIds = React.useMemo(
    () => tasks
      .filter((task) => selected.has(task.id)
        && task.status === "completed"
        && !task.result_data?.tags_applied
        && !task.params.target_deleted)
      .map((task) => task.id),
    [selected, tasks],
  );

  const toggleOne = (id: number) => setSelected((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const toggleAll = () => setSelected((previous) => {
    const next = new Set(previous);
    if (allSelected) filteredIds.forEach((id) => next.delete(id));
    else filteredIds.forEach((id) => next.add(id));
    return next;
  });

  const cancelMutation = useMutation({
    mutationFn: (taskId: number) => api(`/api/tasks/${taskId}/cancel`, { method: "POST" }),
    onSuccess: (_data, taskId) => {
      toast.success("任务已取消");
      setSelected((previous) => {
        const next = new Set(previous);
        next.delete(taskId);
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      setCancelTarget(null);
    },
    onError: (err: Error) => toast.error(err.message || "取消失败"),
  });

  const dismissMutation = useMutation({
    mutationFn: (taskId: number) => api(`/api/tasks/${taskId}/dismiss`, { method: "POST" }),
    onSuccess: (_data, taskId) => {
      toast.success("已忽略模型识别错误");
      setSelected((previous) => {
        const next = new Set(previous);
        next.delete(taskId);
        return next;
      });
      setDismissTarget(null);
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (err: Error) => toast.error(err.message || "忽略失败"),
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: (ids: number[]) => api<{ deleted: number }>("/api/admin/tasks/bulk-delete", {
      method: "POST",
      json: { task_ids: ids },
    }),
    onSuccess: () => {
      toast.success("任务记录已删除");
      setSelected(new Set());
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (err: Error) => toast.error(err.message || "批量删除失败"),
  });

  const invalidateTagQueries = () => {
    void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    void queryClient.invalidateQueries({ queryKey: ["resources"] });
    void queryClient.invalidateQueries({ queryKey: ["resource-detail"] });
    void queryClient.invalidateQueries({ queryKey: ["shows"] });
    void queryClient.invalidateQueries({ queryKey: ["home"] });
  };

  const bulkApplyMutation = useMutation({
    mutationFn: (ids: number[]) => api<{ applied: number; skipped: number; failed: number; errors: Array<{ task_id: number; message: string }> }>(
      "/api/ai-tagging/tasks/batch-apply",
      { method: "POST", json: { task_ids: ids } },
    ),
    onSuccess: (result) => {
      if (result.applied > 0) {
        toast.success(`已写入 ${result.applied} 条任务的标签${result.failed ? `，${result.failed} 条未写入` : ""}`);
      } else if (result.failed > 0) {
        toast.error(result.errors[0]?.message || "应用标签失败");
      } else {
        toast.info("没有需要写入的标签");
      }
      setBulkApplyOpen(false);
      setSelected(new Set());
      invalidateTagQueries();
    },
    onError: (err: Error) => toast.error(err.message || "应用标签失败"),
  });

  const applyAllMutation = useMutation({
    mutationFn: () => api<{ matched: number; applied: number; skipped: number; failed: number; errors: Array<{ task_id: number; message: string }> }>(
      "/api/ai-tagging/tasks/apply-pending",
      { method: "POST", json: ownerIdParam != null ? { owner_id: ownerIdParam } : {} },
    ),
    onSuccess: (result) => {
      if (result.matched === 0) {
        toast.info("没有待确认的标注任务");
      } else if (result.applied > 0) {
        toast.success(`已写入 ${result.applied} 条任务的标签${result.failed ? `，${result.failed} 条未写入` : ""}`);
      } else if (result.failed > 0) {
        toast.error(result.errors[0]?.message || "应用标签失败");
      }
      setApplyAllOpen(false);
      setSelected(new Set());
      invalidateTagQueries();
    },
    onError: (err: Error) => toast.error(err.message || "应用全部标注失败"),
  });

  const showOwner = canManage;
  const emptyText = search
    ? `没有匹配“${search}”的标注任务`
    : filter === "all"
      ? "暂无标注任务"
      : `无${STATUS_LABEL[filter as TaskStatus] || ""}的标注任务`;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <TaskFilterBar
        isAdmin={isAdmin}
        ownerFilter={ownerFilter}
        onOwnerFilterChange={setOwnerFilter}
        filter={filter}
        onFilterChange={setFilter}
        searchInput={searchInput}
        onSearchInputChange={setSearchInput}
        searchPlaceholder="搜索素材名称或模型"
        statuses={AI_STATUS_FILTERS}
        selectedCount={selected.size}
        bulkDeletePending={bulkDeleteMutation.isPending}
        onBulkDelete={() => setBulkDeleteOpen(true)}
        onBulkApply={() => setBulkApplyOpen(true)}
        bulkApplyDisabled={selectedApplicableIds.length === 0}
        bulkApplyPending={bulkApplyMutation.isPending || applyAllMutation.isPending}
        onApplyAllPending={() => setApplyAllOpen(true)}
      />

      <div ref={listContainerRef} className="surface min-h-0 flex-1 overflow-auto">
        {isMeasuring || isLoading ? (
          <div className="flex items-center justify-center py-16 text-muted-foreground">
            <Loader2 className="mr-2 h-5 w-5 animate-spin" /> 加载中…
          </div>
        ) : isError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            加载失败：{(error as Error)?.message || "未知错误"}
          </div>
        ) : tasks.length === 0 ? (
          <div className="rounded-md border border-dashed py-16 text-center text-sm text-muted-foreground">{emptyText}</div>
        ) : (
          <div className="overflow-hidden">
            <Table className="min-w-[1180px]">
              <TableHeader>
                <TableRow className="bg-muted/30 hover:bg-muted/30">
                  {isAdmin && (
                    <TableHead className="w-10">
                      <Checkbox checked={allSelected || (someSelected ? "indeterminate" : false)} onCheckedChange={toggleAll} disabled={filteredIds.length === 0} />
                    </TableHead>
                  )}
                  <TableHead className="w-16">ID</TableHead>
                  <TableHead className="w-[180px]">标注对象</TableHead>
                  <TableHead className="w-[130px]">模型</TableHead>
                  <TableHead className="w-[100px]">状态</TableHead>
                  <TableHead className="w-[190px]">结果</TableHead>
                  {showOwner && <TableHead className="w-[110px]">提交人</TableHead>}
                  <TableHead className="w-[100px]">提交时间</TableHead>
                  <TableHead className="w-[80px]">耗时</TableHead>
                  <TableHead className="w-[180px]">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tasks.map((task) => (
                  <AiTaggingRow
                    key={task.id}
                    task={task}
                    onOpenDetails={() => setDetailTask(task)}
                    onCancel={setCancelTarget}
                    onDismiss={setDismissTarget}
                    onApply={(target) => setApplyTaskId(target.id)}
                    canManage={canManage}
                    showOwner={showOwner}
                    isAdmin={isAdmin}
                    isSelected={selected.has(task.id)}
                    onSelectToggle={() => toggleOne(task.id)}
                  />
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      <ListFooter
        page={page}
        pageSize={pageSize}
        total={!isLoading && !isError ? total : 0}
        onPageChange={setPage}
        loading={isLoading}
        reserve
      />

      <Dialog open={!!detailTask} onOpenChange={(open) => { if (!open) setDetailTask(null); }}>
        {detailTask && (
          <TaskDetail
            task={detailTask}
            onClose={() => setDetailTask(null)}
            onApplyTagging={(task) => { setDetailTask(null); setApplyTaskId(task.id); }}
            onDelete={canManage ? (task) => { setDetailTask(null); setDeleteTarget(task); } : undefined}
          />
        )}
      </Dialog>

      <ApplyTaggingDialog
        open={applyTaskId != null}
        taskId={applyTaskId}
        onOpenChange={(open) => { if (!open) setApplyTaskId(null); }}
        onApplied={() => { void queryClient.invalidateQueries({ queryKey: ["tasks"] }); }}
      />

      <Dialog open={!!cancelTarget} onOpenChange={(open) => { if (!open) setCancelTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>确认停止任务</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            确定要停止标注任务
            <span className="mx-1 font-semibold text-foreground">#{cancelTarget?.id}</span>
            吗？此操作不可撤销。
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelTarget(null)} disabled={cancelMutation.isPending}>取消</Button>
            <Button variant="destructive" onClick={() => cancelTarget && cancelMutation.mutate(cancelTarget.id)} disabled={cancelMutation.isPending}>
              {cancelMutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}确认停止
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DeleteTaskConfirm task={deleteTarget} onClose={() => setDeleteTarget(null)} onDeleted={() => setDetailTask(null)} />

      <ConfirmDialog
        open={!!dismissTarget}
        onOpenChange={(open) => { if (!open) setDismissTarget(null); }}
        title="忽略任务错误"
        description={`确定忽略标注任务 #${dismissTarget?.id ?? ""} 的错误吗？忽略后任务会标记为已取消。`}
        confirmLabel="忽略任务"
        destructive
        loading={dismissMutation.isPending}
        onConfirm={() => dismissTarget && dismissMutation.mutate(dismissTarget.id)}
      />

      <ConfirmDialog
        open={bulkDeleteOpen}
        onOpenChange={setBulkDeleteOpen}
        title="批量删除任务记录"
        description={`确定删除选中的 ${selected.size} 条任务记录吗？未完成的任务将停止；已写入的标签不受影响。`}
        confirmLabel="删除记录"
        destructive
        loading={bulkDeleteMutation.isPending}
        onConfirm={() => bulkDeleteMutation.mutate(Array.from(selected), { onSuccess: () => setBulkDeleteOpen(false) })}
      />

      <ConfirmDialog
        open={bulkApplyOpen}
        onOpenChange={setBulkApplyOpen}
        title="应用选中的标注建议"
        description={`确定把选中的 ${selectedApplicableIds.length} 条任务的建议标签追加到对应素材吗？已有标签会保留；未完成、已写入或素材已删除的任务会被跳过。`}
        confirmLabel={`应用 ${selectedApplicableIds.length} 条`}
        loading={bulkApplyMutation.isPending}
        onConfirm={() => bulkApplyMutation.mutate(selectedApplicableIds)}
      />

      <ConfirmDialog
        open={applyAllOpen}
        onOpenChange={setApplyAllOpen}
        title="应用全部待确认建议"
        description={`确定把${ownerIdParam != null ? "当前提交人筛选范围内" : "当前账号可管理"}所有“已完成但待确认”的标注任务写入素材吗？已有标签会保留，未写入的旧任务也会一并处理。`}
        confirmLabel="全部应用"
        loading={applyAllMutation.isPending}
        onConfirm={() => applyAllMutation.mutate()}
      />
    </div>
  );
}

/* ---------- Download Tasks Tab ---------- */

const DOWNLOAD_TYPE_LABEL: Record<string, string> = {
  pdf: "PDF（纯图）",
  pptx_images: "PPT（纯图）",
  pptx: "PPT（无内嵌字体）",
  pptx_fonts: "ZIP（PPT + 字体包）",
  zip: "ZIP（逐个 PPT）",
  zip_fonts: "ZIP（PPT + 字体包）",
};

function formatFileSize(bytes?: number | null): string {
  if (bytes == null || bytes <= 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function downloadTaskShowName(task: Task): string {
  return (
    task.params?.show_name ||
    task.params?.name_prefix ||
    (task.params?.show_id ? `#${task.params.show_id}` : "—")
  );
}

function DownloadTasksTab({ canManage }: { canManage: boolean }) {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [filter, setFilter] = React.useState<"all" | TaskStatus>("all");
  const [selected, setSelected] = React.useState<Set<number>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = React.useState(false);
  // 用户维度筛选："all" = 所有用户；"self" = 仅自己；其他为某个用户 id 的字符串形式
  const [ownerFilter, setOwnerFilter] = React.useState<string>("all");
  // 搜索输入值与防抖后的实际查询值分开
  const [searchInput, setSearchInput] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [page, setPage] = React.useState(1);

  // 表格容器引用 + 自适应分页大小（根据可用高度动态计算）
  const listContainerRef = React.useRef<HTMLDivElement | null>(null);
  const pageSize = useAdaptivePageSize(listContainerRef);

  const isAdmin = canManage;
  const showOwner = canManage;
  const currentUserId = user?.id ?? null;

  // 动态计算向后端传递的 owner_id（仅管理员能传，非管理员后端会忽略）
  const ownerIdParam = React.useMemo<number | undefined>(() => {
    if (!isAdmin) return undefined;
    if (ownerFilter === "all") return undefined;
    if (ownerFilter === "self") return currentUserId ?? undefined;
    const n = Number(ownerFilter);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }, [isAdmin, ownerFilter, currentUserId]);

  // 输入防抖 300ms
  React.useEffect(() => {
    const t = window.setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  // 筛选/搜索/用户/分页大小变化时重置页码（避免越界）
  React.useEffect(() => {
    setPage(1);
  }, [filter, ownerIdParam, search, pageSize]);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["tasks", "download", ownerIdParam ?? "all", filter, search, page, pageSize],
    queryFn: async () => {
      const params: Record<string, string | number> = {
        task_type: "download",
        page,
        page_size: pageSize,
      };
      if (ownerIdParam != null) params.owner_id = ownerIdParam;
      if (filter !== "all") params.status = filter;
      if (search) params.search = search;
      return api<TaskListResponse>("/api/tasks", { params });
    },
    // pageSize 首次完成测量前不发起请求，避免无意义的占位查询
    enabled: pageSize > 0,
    refetchInterval: (query) => {
      const list = query.state.data?.items ?? [];
      const hasActive = list.some((t) => ACTIVE_STATUSES.includes(t.status as TaskStatus));
      return hasActive ? 3000 : 15000;
    },
    refetchOnWindowFocus: true,
    placeholderData: (prev) => prev,
  });

  // 容器尚未测量完成时（pageSize=0），视为加载态
  const isMeasuring = pageSize === 0;

  const tasks = data?.items ?? [];
  const total = data?.total ?? tasks.length;
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));

  const filteredIds = React.useMemo(() => tasks.map((t) => t.id), [tasks]);
  const allSelected = filteredIds.length > 0 && filteredIds.every((id) => selected.has(id));
  const someSelected = filteredIds.some((id) => selected.has(id)) && !allSelected;

  const toggleOne = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) filteredIds.forEach((id) => next.delete(id));
      else filteredIds.forEach((id) => next.add(id));
      return next;
    });
  };

  const bulkDelMut = useMutation({
    mutationFn: async (ids: number[]) =>
      api<{ deleted: number }>("/api/admin/tasks/bulk-delete", {
        method: "POST",
        json: { task_ids: ids },
      }),
    onSuccess: (data) => {
      toast.success(`已删除 ${data.deleted} 个任务`);
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: ["tasks", "download"] });
    },
    onError: (err: Error) => toast.error(err.message || "批量删除失败"),
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <TaskFilterBar
        isAdmin={isAdmin}
        ownerFilter={ownerFilter}
        onOwnerFilterChange={setOwnerFilter}
        filter={filter}
        onFilterChange={setFilter}
        searchInput={searchInput}
        onSearchInputChange={setSearchInput}
        searchPlaceholder="搜索追踪码、放映名称或文件名"
        selectedCount={selected.size}
        bulkDeletePending={bulkDelMut.isPending}
        onBulkDelete={() => {
          setBulkDeleteOpen(true);
        }}
      />

      {/* 内容区 */}
      <div ref={listContainerRef} className="surface min-h-0 flex-1 overflow-auto">
        {isMeasuring || isLoading ? (
          <div className="flex items-center justify-center py-16 text-muted-foreground">
            <Loader2 className="mr-2 h-5 w-5 animate-spin" /> 加载中…
          </div>
        ) : isError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            加载失败：{(error as Error)?.message || "未知错误"}
          </div>
        ) : tasks.length === 0 ? (
          <div className="rounded-md border border-dashed py-16 text-center text-sm text-muted-foreground">
            {search
              ? `没有匹配“${search}”的下载任务`
              : filter === "all"
                ? "暂无下载任务"
                : `无${STATUS_LABEL[filter as TaskStatus] || ""}的下载任务`}
          </div>
        ) : (
          <TooltipProvider delayDuration={150}>
          <div className="overflow-hidden">
            <Table className="min-w-[1120px]">
              <TableHeader>
                <TableRow className="bg-muted/30 hover:bg-muted/30">
                  {isAdmin && (
                    <TableHead className="w-10">
                      <Checkbox
                        checked={allSelected || (someSelected ? "indeterminate" : false)}
                        onCheckedChange={toggleAll}
                        disabled={filteredIds.length === 0}
                      />
                    </TableHead>
                  )}
                  <TableHead className="w-20">ID</TableHead>
                  <TableHead>放映名称</TableHead>
                  <TableHead className="w-28">下载类型</TableHead>
                  <TableHead className="w-44">状态</TableHead>
                  <TableHead className="w-32">追踪码</TableHead>
                  {showOwner && <TableHead className="w-28">提交人</TableHead>}
                  <TableHead className="w-24">提交时间</TableHead>
                  <TableHead className="w-28">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tasks.map((task) => (
                  <DownloadTaskRow
                    key={task.id}
                    task={task}
                    showOwner={showOwner}
                    isAdmin={isAdmin}
                    isSelected={selected.has(task.id)}
                    onSelectToggle={() => toggleOne(task.id)}
                  />
                ))}
              </TableBody>
            </Table>
          </div>
          </TooltipProvider>
        )}
      </div>

      {/* 分页 */}
      <ListFooter
        page={page}
        pageSize={pageSize}
        total={!isLoading && !isError ? total : 0}
        onPageChange={setPage}
        loading={isLoading}
        reserve
      />
      <ConfirmDialog
        open={bulkDeleteOpen}
        onOpenChange={setBulkDeleteOpen}
        title="批量删除任务记录"
        description={`确定删除选中的 ${selected.size} 条下载任务记录吗？未完成的任务将停止，删除后无法再从此记录下载文件；已保存到你设备的文件不受影响。`}
        confirmLabel="删除记录"
        destructive
        loading={bulkDelMut.isPending}
        onConfirm={() => {
          bulkDelMut.mutate(Array.from(selected), { onSuccess: () => setBulkDeleteOpen(false) });
        }}
      />
    </div>
  );
}

interface DownloadTaskRowProps {
  task: Task;
  showOwner: boolean;
  isAdmin: boolean;
  isSelected: boolean;
  onSelectToggle: () => void;
}

function DownloadTaskRow({ task, showOwner, isAdmin, isSelected, onSelectToggle }: DownloadTaskRowProps) {
  const [downloading, setDownloading] = React.useState(false);
  const status = task.status as TaskStatus;
  const isCompleted = status === "completed";
  const isFailed = status === "failed";
  const isCancelled = status === "cancelled";
  const isProgressing = status === "processing" || status === "pending" || status === "uploading";

  const percent =
    task.total > 0
      ? Math.min(100, Math.round((task.progress / task.total) * 100))
      : task.progress > 0 && task.progress <= 100
        ? Math.round(task.progress)
        : 0;

  const downloadType = task.params?.download_type || "";
  const downloadLabel = task.params?.embed_fonts
    ? "PPT（内嵌字体）"
    : task.params?.with_fonts && downloadType === "pptx"
      ? "ZIP（PPT + 字体包）"
      : DOWNLOAD_TYPE_LABEL[downloadType] || downloadType;
  const fileName = task.params?.file_name;
  const fileSize = task.params?.file_size;
  const trackCode = task.params?.track_code;
  const clientIp = task.params?.client_ip;
  const isExpired = task.result_data?.expired === true;

  const handleDownload = async () => {
    if (isExpired) {
      toast.error("下载文件已过期，请重新发起下载");
      return;
    }
    if (downloading) return;
    setDownloading(true);
    try {
      await downloadFile(`/api/downloads/${task.id}/file`, fileName);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "下载失败");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <TableRow>
      {isAdmin && (
        <TableCell onClick={(e) => e.stopPropagation()}>
          <Checkbox checked={isSelected} onCheckedChange={onSelectToggle} />
        </TableCell>
      )}

      <TableCell className="font-mono text-xs text-muted-foreground">#{task.id}</TableCell>

      <TableCell>
        <div className="flex flex-col gap-0.5">
          <TableText className="text-sm font-medium" text={downloadTaskShowName(task)} />
          <span className="text-[11px] text-muted-foreground">
            {task.params?.with_fonts && <span>含字体打包</span>}
            {task.params?.with_fonts && isCompleted && fileSize ? <span> · </span> : null}
            {isCompleted && fileSize ? (
              <span className="tabular-nums">{formatFileSize(fileSize)}</span>
            ) : null}
            {!task.params?.with_fonts && !(isCompleted && fileSize) && <span>&nbsp;</span>}
          </span>
        </div>
      </TableCell>

      <TableCell>
        <span className="inline-flex max-w-full items-center rounded-md border bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground">
          <TableText text={downloadLabel || "—"} />
        </span>
      </TableCell>

      {/* 状态（含进度） */}
      <TableCell>
        <span
          className={cn(
            "inline-flex h-5 items-center gap-1 text-[11px]",
            isProgressing && "rounded-full border px-2.5 font-medium",
            isCompleted && "text-emerald-600",
            isFailed && "text-destructive max-w-full truncate",
            isCancelled && "text-muted-foreground",
          )}
          title={isFailed ? task.error_message || "处理失败" : undefined}
        >
          {statusIcon(status)}
          {isProgressing && percent > 0
            ? `${STATUS_LABEL[status] || status} ${percent}%`
            : STATUS_LABEL[status] || status}
        </span>
      </TableCell>

      {/* 追踪码（hover 显示 IP） */}
      <TableCell className="font-mono text-xs text-muted-foreground">
        {trackCode ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span tabIndex={0} className="block cursor-default truncate border-b border-dashed border-muted-foreground/40">
                {trackCode}
              </span>
            </TooltipTrigger>
            <TooltipPortal><TooltipContent side="top" className="max-w-[min(24rem,calc(100vw-2rem))] break-all font-mono">
              <div className="flex flex-col gap-0.5">
                <span>追踪码：{trackCode}</span>
                <span>客户端IP：{clientIp || "—"}</span>
              </div>
            </TooltipContent></TooltipPortal>
          </Tooltip>
        ) : clientIp ? (
          <TableText className="text-muted-foreground/80" text={clientIp} />
        ) : (
          <span className="text-muted-foreground/60">—</span>
        )}
      </TableCell>

      {showOwner && (
        <TableCell className="whitespace-nowrap">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <User className="h-3 w-3 shrink-0" />
            <TableText text={ownerDisplay(task.owner, task.owner_id)} />
          </div>
        </TableCell>
      )}

      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
        {formatRelativeTime(task.created_at)}
      </TableCell>

      <TableCell className="w-28">
        <div className="flex h-7 items-center">
          {isCompleted && isExpired ? (
            <span className="text-[11px] text-muted-foreground">已过期</span>
          ) : isCompleted ? (
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 text-xs"
              disabled={downloading}
              onClick={handleDownload}
            >
              {downloading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              下载
            </Button>
          ) : (
            <span className="text-[11px] text-muted-foreground">—</span>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}
