import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FileText, ImageIcon, Loader2, ScanText } from "lucide-react";
import { toast } from "sonner";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TagInput } from "@/components/resource/TagInput";
import { MetadataTagSelect } from "@/components/resource/MetadataTagSelect";
import { UserPicker } from "@/components/resource/UserPicker";
import { FilePickerCard } from "@/components/resource/FilePickerCard";
import { RichTextEditor } from "@/components/resource/RichTextEditor";
import { ResourceDeletionDialog } from "@/components/resource/ResourceDeletionDialog";
import {
  ResourceTitleSyncPreview,
  type TitleSyncPreviewState,
} from "@/components/resource/ResourceTitleSyncPreview";
import { ResourceTitleTemplatePicker } from "@/components/resource/ResourceTitleTemplatePicker";
import {
  DEFAULT_RESOURCE_SUBJECT,
  MANAGEMENT_SCOPE_OPTIONS,
  VISIBILITY_SCOPE_OPTIONS,
} from "@/lib/constants";
import { api, apiNdjson, apiUpload } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { parsePreviewRenderEvent } from "@/lib/resourceImportStream";
import { parseTags, Resource, serializeTags, type TemplateItem } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface ResourceEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 为 null 表示创建模式 */
  resource: Resource | null;
  tagSuggestions: string[];
  subjectSuggestions: string[];
}

type ScopeValue = "public" | "partial" | "private";
type CommonRemarkApplyScope = "latest" | "all";

interface FormState {
  name: string;
  subject: string;
  tagList: string[];
  status: string;
  visibility_scope: ScopeValue | "";
  management_scope: ScopeValue | "";
  visible_user_ids: number[];
  visible_user_tags: string[];
  manage_user_ids: number[];
  manage_user_tags: string[];
  pptFile: File | null;
  pngFile: File | null;
  common_remark_html: string;
  common_remark_apply_scope: CommonRemarkApplyScope;
}

function defaultForm(resource: Resource | null): FormState {
  if (!resource) {
    return {
      name: "",
      subject: DEFAULT_RESOURCE_SUBJECT,
      tagList: [],
      status: "",
      visibility_scope: "",
      management_scope: "",
      visible_user_ids: [],
      visible_user_tags: [],
      manage_user_ids: [],
      manage_user_tags: [],
      pptFile: null,
      pngFile: null,
      common_remark_html: "",
      common_remark_apply_scope: "latest",
    };
  }
  return {
    name: resource.name,
    subject: resource.subject || DEFAULT_RESOURCE_SUBJECT,
    tagList: parseTags(resource.tags),
    status: resource.status,
    visibility_scope: resource.visibility_scope,
    management_scope: resource.management_scope,
    visible_user_ids: resource.visible_user_ids ?? [],
    visible_user_tags: resource.visible_user_tags ?? [],
    manage_user_ids: resource.manage_user_ids ?? [],
    manage_user_tags: resource.manage_user_tags ?? [],
    pptFile: null,
    pngFile: null,
    common_remark_html: resource.current?.common_remark_html ?? "",
    common_remark_apply_scope: "latest",
  };
}

type TitleSyncPreviewResponse =
  | {
      supported: true;
      session_id: string;
      old_title: string;
      new_title: string;
      base_version_no: number;
      template_id?: number | null;
      template_name?: string | null;
      removed_title?: string | null;
    }
  | {
      supported: false;
      reason: string;
      message?: string;
    };

interface TitleTemplatePickerState {
  newTitle: string;
  templates: TemplateItem[] | null;
  loading: boolean;
  error: string | null;
  selectingTemplateId: number | null;
}

function metadataFromForm(form: FormState) {
  return {
    name: form.name.trim(),
    subject: form.subject.trim() || DEFAULT_RESOURCE_SUBJECT,
    tags: serializeTags(form.tagList),
    status: form.status,
    visibility_scope: form.visibility_scope,
    management_scope: form.management_scope,
    visible_user_ids:
      form.visibility_scope === "partial" ? form.visible_user_ids : [],
    visible_user_tags:
      form.visibility_scope === "partial" ? form.visible_user_tags : [],
    manage_user_ids:
      form.management_scope === "partial" ? form.manage_user_ids : [],
    manage_user_tags:
      form.management_scope === "partial" ? form.manage_user_tags : [],
  };
}

export function ResourceEditDialog({
  open,
  onOpenChange,
  resource,
  tagSuggestions,
}: ResourceEditDialogProps) {
  const isCreate = resource == null;
  const [form, setForm] = React.useState<FormState>(() => defaultForm(resource));
  const [deletionOpen, setDeletionOpen] = React.useState(false);
  const [deletionMode, setDeletionMode] = React.useState<"delete" | "rollback">("delete");
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [titleSync, setTitleSync] = React.useState<TitleSyncPreviewState | null>(null);
  const [titleTemplatePicker, setTitleTemplatePicker] = React.useState<TitleTemplatePickerState | null>(null);
  const [titleSyncChecking, setTitleSyncChecking] = React.useState(false);
  const [titleSaving, setTitleSaving] = React.useState<"iterate" | null>(null);
  const [extractingTitle, setExtractingTitle] = React.useState(false);
  const extractRequestRef = React.useRef(0);
  const titleSyncSessionRef = React.useRef<string | null>(null);
  const titleSyncAbortRef = React.useRef<AbortController | null>(null);
  const titleSyncRequestRef = React.useRef(0);
  const saveIntentRef = React.useRef<"normal" | "only-name" | "fallback">("normal");

  React.useEffect(() => {
    if (open) setForm(defaultForm(resource));
  }, [open, resource]);

  React.useEffect(() => {
    if (!open) return;
    setTitleSync(null);
    setTitleTemplatePicker(null);
    setTitleSyncChecking(false);
    setTitleSaving(null);
    setExtractingTitle(false);
    extractRequestRef.current += 1;
    titleSyncRequestRef.current += 1;
    return () => {
      extractRequestRef.current += 1;
      titleSyncRequestRef.current += 1;
      titleSyncAbortRef.current?.abort();
      titleSyncAbortRef.current = null;
      const sessionId = titleSyncSessionRef.current;
      titleSyncSessionRef.current = null;
      if (sessionId) {
        void api(`/api/resource-import/${sessionId}`, { method: "DELETE" }).catch(() => undefined);
      }
    };
  }, [open, resource?.id]);

  const closeDialog = () => {
    extractRequestRef.current += 1;
    setExtractingTitle(false);
    titleSyncRequestRef.current += 1;
    titleSyncAbortRef.current?.abort();
    titleSyncAbortRef.current = null;
    setTitleSync(null);
    setTitleTemplatePicker(null);
    setTitleSyncChecking(false);
    onOpenChange(false);
  };

  const saveCommonRemarkIfNeeded = async () => {
    if (!resource) return;
    const originalRemark = resource.current?.common_remark_html ?? "";
    const remarkChanged = form.common_remark_html !== originalRemark;
    if (remarkChanged || form.common_remark_apply_scope === "all") {
      await api(`/api/resources/${resource.id}/common-remark`, {
        method: "POST",
        json: {
          content_html: form.common_remark_html,
          apply_scope: form.common_remark_apply_scope,
        },
      });
    }
  };

  const mutation = useMutation({
    mutationFn: async () => {
      if (!form.status) throw new Error("请选择状态");
      if (isCreate) {
        if (!form.pptFile) throw new Error("请上传 PPT 文件");
        if (!form.pngFile) throw new Error("请上传预览图");
        const fd = new FormData();
        fd.append("name", form.name.trim());
        fd.append("subject", form.subject.trim() || DEFAULT_RESOURCE_SUBJECT);
        fd.append("tags", serializeTags(form.tagList));
        fd.append("status", form.status);
        fd.append("visibility_scope", form.visibility_scope);
        fd.append("management_scope", form.management_scope);
        if (form.visibility_scope === "partial") {
          fd.append("visible_user_ids", JSON.stringify(form.visible_user_ids));
          fd.append("visible_user_tags", JSON.stringify(form.visible_user_tags));
        }
        if (form.management_scope === "partial") {
          fd.append("manage_user_ids", JSON.stringify(form.manage_user_ids));
          fd.append("manage_user_tags", JSON.stringify(form.manage_user_tags));
        }
        fd.append("remark_html", form.common_remark_html);
        fd.append("ppt_file", form.pptFile);
        if (form.pngFile) fd.append("png_file", form.pngFile);
        return apiUpload("/api/resources", fd);
      }

      // 编辑：先更新元数据
      await api(`/api/resources/${resource!.id}/metadata`, {
        method: "PUT",
        json: metadataFromForm(form),
      });

      // 通用备注有变动或选中「更新所有版本」时，同步写入
      await saveCommonRemarkIfNeeded();

      return { ok: true };
    },
    onSuccess: () => {
      if (isCreate) toast.success("资源已创建");
      else if (saveIntentRef.current === "only-name") toast.success("已仅修改资源名称，页面标题未同步");
      else if (saveIntentRef.current === "fallback") toast.success("资源已保存；页面标题未同步");
      else toast.success("资源信息已更新");
      queryClient.invalidateQueries({ queryKey: ["resources"] });
      closeDialog();
    },
    onError: (err: Error) => {
      toast.error(err.message || "提交失败");
    },
  });

  const renderTitleSyncPreview = async (sessionId: string) => {
    titleSyncAbortRef.current?.abort();
    const controller = new AbortController();
    titleSyncAbortRef.current = controller;
    setTitleSync((previous) =>
      previous && previous.sessionId === sessionId
        ? {
            ...previous,
            status: "rendering",
            previewUrl: null,
            previewLoaded: false,
            error: null,
            message: "正在提交后台图片渲染任务…",
          }
        : previous,
    );
    let completed = false;
    let receivedPreviewUrl = false;
    try {
      const result = await apiNdjson<unknown, { preview_status?: string; preview_count?: number }>(
        `/api/resource-import/${sessionId}/previews`,
        (raw) => {
          const event = parsePreviewRenderEvent(raw, sessionId, 1, window.location.origin);
          if (event.type === "page") {
            receivedPreviewUrl = true;
            setTitleSync((previous) =>
              previous && previous.sessionId === sessionId
                ? { ...previous, previewUrl: event.preview_url, previewLoaded: false, error: null }
                : previous,
            );
          } else if (event.type === "completed") {
            completed = true;
          } else if (event.type === "error") {
            throw new Error(event.message);
          } else if (event.message) {
            const message = event.message;
            setTitleSync((previous) =>
              previous && previous.sessionId === sessionId ? { ...previous, message } : previous,
            );
          }
        },
        { method: "POST", signal: controller.signal },
      );
      if (!completed || !receivedPreviewUrl) throw new Error("图片渲染结果不完整，请重试");
      if (!controller.signal.aborted) {
        setTitleSync((previous) =>
          previous && previous.sessionId === sessionId
            ? { ...previous, status: "ready", message: "高清图片已生成，请核对新标题", error: null }
            : previous,
        );
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setTitleSync((previous) =>
          previous && previous.sessionId === sessionId
            ? {
                ...previous,
                status: "error",
                previewLoaded: false,
                error: (error as Error).message || "图片渲染失败，请重试",
                message: "后台图片渲染未完成",
              }
            : previous,
        );
      }
    } finally {
      if (titleSyncAbortRef.current === controller) titleSyncAbortRef.current = null;
    }
  };

  const extractPageTitle = async () => {
    if (!resource || extractingTitle || mutation.isPending || titleSaving) return;
    const requestId = ++extractRequestRef.current;
    setExtractingTitle(true);
    try {
      const result = await api<{ title: string }>(`/api/resources/${resource.id}/page-title`);
      if (requestId !== extractRequestRef.current) return;
      const title = (result.title || "").trim();
      if (!title) {
        toast.info("未从当前页面识别到标题，请手动填写");
        return;
      }
      setForm((previous) => ({ ...previous, name: title }));
      toast.success(title === form.name ? "提取结果与当前名称一致" : "已提取页面标题");
    } catch (error) {
      if (requestId !== extractRequestRef.current) return;
      toast.error((error as Error).message || "提取页面标题失败，请重试");
    } finally {
      if (requestId === extractRequestRef.current) setExtractingTitle(false);
    }
  };

  const loadTitleTemplates = async (requestId: number) => {
    setTitleTemplatePicker((previous) => (previous ? { ...previous, loading: true, error: null } : previous));
    try {
      const result = await api<{ items: TemplateItem[] }>("/api/templates", { params: { page_size: 500 } });
      if (requestId !== titleSyncRequestRef.current) return;
      setTitleTemplatePicker((previous) =>
        previous
          ? { ...previous, templates: result.items || [], loading: false, error: null }
          : previous,
      );
    } catch (error) {
      if (requestId !== titleSyncRequestRef.current) return;
      setTitleTemplatePicker((previous) =>
        previous
          ? {
              ...previous,
              templates: previous.templates ?? [],
              loading: false,
              error: (error as Error).message || "标准模板加载失败",
            }
          : previous,
      );
    }
  };

  const startTitleSyncPreview = async (name: string) => {
    if (!resource) return;
    const requestId = ++titleSyncRequestRef.current;
    setTitleSyncChecking(true);
    try {
      const result = await api<TitleSyncPreviewResponse>(
        `/api/resources/${resource.id}/title-sync/preview`,
        { method: "POST", json: { name } },
      );
      if (requestId !== titleSyncRequestRef.current) {
        if (result.supported) {
          void api(`/api/resource-import/${result.session_id}`, { method: "DELETE" }).catch(() => undefined);
        }
        return;
      }
      setTitleSyncChecking(false);
      if (!result.supported) {
        if (result.reason === "no_title_placeholder") {
          setTitleTemplatePicker({
            newTitle: name,
            templates: null,
            loading: true,
            error: null,
            selectingTemplateId: null,
          });
          void loadTitleTemplates(requestId);
          return;
        }
        toast.info(
          result.message
            || (result.reason === "already_matches"
              ? "页面标题已经是该名称，仅保存资源名称"
              : "该页暂不支持标题联动，已仅修改资源名称"),
        );
        saveIntentRef.current = "fallback";
        mutation.mutate();
        return;
      }
      titleSyncSessionRef.current = result.session_id;
      setTitleSync({
        sessionId: result.session_id,
        oldTitle: result.old_title,
        newTitle: result.new_title,
        baseVersionNo: result.base_version_no,
        status: "rendering",
        previewUrl: null,
        previewLoaded: false,
        message: "正在提交后台图片渲染任务…",
        error: null,
        templateId: result.template_id ?? null,
        templateName: result.template_name ?? null,
        removedTitle: result.removed_title ?? null,
      });
      void renderTitleSyncPreview(result.session_id);
    } catch (error) {
      if (requestId !== titleSyncRequestRef.current) return;
      setTitleSyncChecking(false);
      toast.error((error as Error).message || "生成标题预览失败，请重试");
    }
  };

  const startTemplateTitlePreview = async (template: TemplateItem) => {
    if (
      !resource
      || !titleTemplatePicker
      || titleSyncChecking
      || mutation.isPending
      || titleSaving
    ) return;
    const name = titleTemplatePicker.newTitle;
    const requestId = ++titleSyncRequestRef.current;
    setTitleTemplatePicker((previous) =>
      previous ? { ...previous, selectingTemplateId: template.id, error: null } : previous,
    );
    try {
      const result = await api<TitleSyncPreviewResponse>(
        `/api/resources/${resource.id}/title-sync/preview`,
        { method: "POST", json: { name, template_id: template.id } },
      );
      if (requestId !== titleSyncRequestRef.current) {
        if (result.supported) {
          void api(`/api/resource-import/${result.session_id}`, { method: "DELETE" }).catch(() => undefined);
        }
        return;
      }
      if (!result.supported) {
        setTitleTemplatePicker((previous) =>
          previous
            ? {
                ...previous,
                selectingTemplateId: null,
                error: result.message || "该标准模板暂不可用，请换一个",
              }
            : previous,
        );
        return;
      }
      titleSyncSessionRef.current = result.session_id;
      setTitleTemplatePicker((previous) =>
        previous ? { ...previous, selectingTemplateId: null, error: null } : previous,
      );
      setTitleSync({
        sessionId: result.session_id,
        oldTitle: result.old_title,
        newTitle: result.new_title,
        baseVersionNo: result.base_version_no,
        status: "rendering",
        previewUrl: null,
        previewLoaded: false,
        message: "正在提交后台图片渲染任务…",
        error: null,
        templateId: result.template_id ?? template.id,
        templateName: result.template_name ?? template.name,
        removedTitle: result.removed_title ?? null,
      });
      void renderTitleSyncPreview(result.session_id);
    } catch (error) {
      if (requestId !== titleSyncRequestRef.current) return;
      setTitleTemplatePicker((previous) =>
        previous
          ? {
              ...previous,
              selectingTemplateId: null,
              error: (error as Error).message || "生成模板标题预览失败，请重试",
            }
          : previous,
      );
    }
  };

  const retryLoadTitleTemplates = () => {
    if (!titleTemplatePicker) return;
    const requestId = ++titleSyncRequestRef.current;
    void loadTitleTemplates(requestId);
  };

  const resetTitleSyncPreview = () => {
    titleSyncRequestRef.current += 1;
    titleSyncAbortRef.current?.abort();
    titleSyncAbortRef.current = null;
    const sessionId = titleSyncSessionRef.current;
    titleSyncSessionRef.current = null;
    if (sessionId) {
      void api(`/api/resource-import/${sessionId}`, { method: "DELETE" }).catch(() => undefined);
    }
    setTitleSyncChecking(false);
    setTitleSync(null);
  };

  const saveOnlyName = () => {
    if (mutation.isPending || titleSaving) return;
    saveIntentRef.current = "only-name";
    mutation.mutate();
  };

  const commitTitleSync = async () => {
    if (
      !resource
      || !titleSync
      || titleSync.status !== "ready"
      || !titleSync.previewLoaded
      || titleSaving
      || mutation.isPending
    ) return;
    setTitleSaving("iterate");
    try {
      const result = await api<{ version_no: number; resource_id: number }>(
        `/api/resources/${resource.id}/title-sync/${titleSync.sessionId}/commit`,
        { method: "POST", json: metadataFromForm(form) },
      );
      let remarkError: string | null = null;
      try {
        await saveCommonRemarkIfNeeded();
      } catch (error) {
        remarkError = (error as Error).message || "未知错误";
      }
      toast.success(`标题已同步，v${result.version_no} 已创建`);
      if (remarkError) toast.error(`新版本已创建，但通用备注保存失败：${remarkError}`);
      await queryClient.invalidateQueries({ queryKey: ["resources"] });
      titleSyncSessionRef.current = null;
      closeDialog();
    } catch (error) {
      toast.error((error as Error).message || "标题同步迭代失败");
    } finally {
      setTitleSaving(null);
    }
  };

  const handlePreviewLoaded = () => {
    setTitleSync((previous) => (previous ? { ...previous, previewLoaded: true } : previous));
  };
  const handlePreviewError = () => {
    setTitleSync((previous) =>
      previous
        ? { ...previous, status: "error", previewLoaded: false, error: "确认图加载失败，请重新生成" }
        : previous,
    );
  };
  const retryTitleSyncPreview = () => {
    if (titleSync) void renderTitleSyncPreview(titleSync.sessionId);
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      onOpenChange(true);
      return;
    }
    if (mutation.isPending || titleSaving) {
      toast.info(titleSaving === "iterate" ? "正在保存新版本，请稍候" : "正在保存，请稍候");
      return;
    }
    closeDialog();
  };

  const changeTitleTemplate = () => {
    if (mutation.isPending || titleSaving) return;
    resetTitleSyncPreview();
    setTitleTemplatePicker((previous) =>
      previous ? { ...previous, error: null, selectingTemplateId: null } : previous,
    );
  };

  const returnToEdit = () => {
    if (mutation.isPending || titleSaving) return;
    resetTitleSyncPreview();
    setTitleTemplatePicker(null);
  };

  const handleRollback = () => { setDeletionMode("rollback"); setDeletionOpen(true); };
  const handleDelete = () => { setDeletionMode("delete"); setDeletionOpen(true); };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (titleSyncChecking || extractingTitle || mutation.isPending || titleSaving) return;
    if (!form.name.trim()) {
      toast.error("请填写资源名称");
      return;
    }
    if (isCreate && !form.pptFile) {
      toast.error("请上传 PPT 文件");
      return;
    }
    if (isCreate && !form.pngFile) {
      toast.error("请上传预览图");
      return;
    }
    if (form.visibility_scope === "partial" && form.visible_user_ids.length === 0 && form.visible_user_tags.length === 0) {
      toast.error("可见范围为部分时请至少选择一位用户或一个用户标签");
      return;
    }
    if (isCreate && !form.visibility_scope) {
      toast.error("请选择可见范围");
      return;
    }
    if (form.management_scope === "partial" && form.manage_user_ids.length === 0 && form.manage_user_tags.length === 0) {
      toast.error("管理范围为部分时请至少选择一位用户或一个用户标签");
      return;
    }
    if (isCreate && !form.management_scope) {
      toast.error("请选择管理范围");
      return;
    }
    const nextName = form.name.trim();
    if (!isCreate && resource && nextName !== resource.name) {
      void startTitleSyncPreview(nextName);
      return;
    }
    saveIntentRef.current = "normal";
    mutation.mutate();
  };

  const ownerId = resource?.owner_id ?? user?.id;
  return (
    <>
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className={cn(
          "flex max-h-[90vh] flex-col overflow-hidden",
          titleSync || titleTemplatePicker ? "max-w-4xl" : "max-w-3xl",
        )}
      >
        <DialogHeader>
          <DialogTitle>
            {isCreate ? "资源导入" : titleSync ? "同步页面标题" : titleTemplatePicker ? "选择标题模板" : "编辑信息"}
          </DialogTitle>
          <DialogDescription>
            {isCreate
              ? "上传 PPT 与预览图，并补充资源的元数据、访问范围与通用备注"
              : titleSync
                ? "已为当前版本生成新标题的临时预览，请确认是否迭代为新版本"
                : titleTemplatePicker
                  ? "当前页没有标准标题占位符，请选择标准模板的标题样式生成预览"
                  : "修改资源的元数据与访问范围"}
          </DialogDescription>
        </DialogHeader>

        {titleSync ? (
          <ResourceTitleSyncPreview
            state={titleSync}
            oldPreviewUrl={resource?.current?.original_preview_url ?? resource?.current?.preview_url ?? null}
            nextVersionNo={(resource?.current?.version_no ?? resource?.current_version ?? 1) + 1}
            saving={titleSaving ?? (mutation.isPending ? "only-name" : null)}
            onPreviewLoad={handlePreviewLoaded}
            onPreviewError={handlePreviewError}
            onRetry={retryTitleSyncPreview}
            onBack={returnToEdit}
            onSaveOnly={saveOnlyName}
            onCommit={() => void commitTitleSync()}
            onChangeTemplate={titleSync.templateId != null ? changeTitleTemplate : undefined}
          />
        ) : titleTemplatePicker ? (
          <ResourceTitleTemplatePicker
            newTitle={titleTemplatePicker.newTitle}
            templates={titleTemplatePicker.templates}
            loading={titleTemplatePicker.loading}
            error={titleTemplatePicker.error}
            selectingTemplateId={titleTemplatePicker.selectingTemplateId}
            saving={mutation.isPending ? "only-name" : null}
            onSelect={(template) => void startTemplateTitlePreview(template)}
            onRetryLoad={retryLoadTitleTemplates}
            onBack={returnToEdit}
            onSaveOnly={saveOnlyName}
          />
        ) : (
        <form onSubmit={handleSubmit} className="grid min-h-0 flex-1 gap-4 overflow-y-auto px-0.5 pb-1">
          {/* 创建模式：文件上传放在最上方 */}
          {isCreate && (
            <section className="grid gap-3 rounded-lg border bg-muted/30 p-4">
              <header className="flex items-center justify-between">
                <span className="text-sm font-medium">上传文件</span>
                <span className="text-xs text-muted-foreground">PPT 与预览图均为必填</span>
              </header>
              <div className="grid gap-3 sm:grid-cols-2">
                <FilePickerCard
                  id="res-ppt"
                  label="PPT 文件"
                  accept=".ppt,.pptx"
                  file={form.pptFile}
                  icon={<FileText className="h-4 w-4" />}
                  onChange={(f) => setForm({ ...form, pptFile: f })}
                />
                <FilePickerCard
                  id="res-png"
                  label="PNG 文件"
                  accept="image/png,image/jpeg"
                  file={form.pngFile}
                  icon={<ImageIcon className="h-4 w-4" />}
                  onChange={(f) => setForm({ ...form, pngFile: f })}
                />
              </div>
            </section>
          )}

          {/* 名称 */}
          <div className="grid gap-1.5">
            <Label htmlFor="res-name">资源名称</Label>
            <div className="relative">
              <Input
                id="res-name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className={!isCreate ? "pr-28" : undefined}
                required
              />
              {!isCreate && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="absolute right-1 top-1/2 h-7 -translate-y-1/2 px-2 text-xs text-muted-foreground hover:text-foreground"
                  title="读取当前页面 PPT 中的标题并填入资源名称"
                  disabled={extractingTitle || mutation.isPending || titleSyncChecking || titleSaving !== null}
                  onClick={() => void extractPageTitle()}
                >
                  {extractingTitle ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ScanText className="h-4 w-4" />
                  )}
                  {extractingTitle ? "提取中…" : "提取标题"}
                </Button>
              )}
            </div>
            {!isCreate && (
              <p className="text-xs leading-5 text-muted-foreground">
                修改名称并保存后，会先生成包含新标题的预览图，再让你选择是否迭代为新版本。
              </p>
            )}
          </div>

          {/* 主体 + 状态 */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="res-subject">主体</Label>
              <MetadataTagSelect
                id="res-subject"
                domain="subject"
                value={form.subject}
                onChange={(value) => setForm({ ...form, subject: value })}
              />
            </div>

            <div className="grid gap-1.5">
              <Label>状态 <span className="text-destructive">*</span></Label>
              <MetadataTagSelect
                domain="status"
                value={form.status}
                onChange={(value) => setForm({ ...form, status: value })}
              />
            </div>
          </div>

          {/* 标签 */}
          <div className="grid gap-1.5">
            <Label>分类标签</Label>
            <TagInput
              value={form.tagList}
              onChange={(list) => setForm({ ...form, tagList: list })}
              suggestions={tagSuggestions}
            />
          </div>

          {/* 可见 / 管理 范围：两列 Select 并排；任一选 partial 时，用户选择器独占一行 */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label>可见范围 {isCreate && <span className="text-destructive">*</span>}</Label>
              <Select
                value={form.visibility_scope}
                onValueChange={(v) =>
                  setForm({ ...form, visibility_scope: v as ScopeValue })
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder="请选择可见范围" />
                </SelectTrigger>
                <SelectContent>
                  {VISIBILITY_SCOPE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>管理范围 {isCreate && <span className="text-destructive">*</span>}</Label>
              <Select
                value={form.management_scope}
                onValueChange={(v) =>
                  setForm({ ...form, management_scope: v as ScopeValue })
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder="请选择管理范围" />
                </SelectTrigger>
                <SelectContent>
                  {MANAGEMENT_SCOPE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {form.visibility_scope === "partial" && (
            <div className="grid gap-1.5">
              <Label className="text-xs text-muted-foreground">可见用户或用户标签（至少选 1 项）</Label>
              <UserPicker
                value={form.visible_user_ids}
                onChange={(ids) => setForm({ ...form, visible_user_ids: ids })}
                tagValue={form.visible_user_tags}
                onTagChange={(tags) => setForm({ ...form, visible_user_tags: tags })}
                allowTagSelection
                lockedIds={ownerId ? [ownerId] : undefined}
              />
            </div>
          )}
          {form.management_scope === "partial" && (
            <div className="grid gap-1.5">
              <Label className="text-xs text-muted-foreground">可管理用户或用户标签（至少选 1 项）</Label>
              <UserPicker
                value={form.manage_user_ids}
                onChange={(ids) => setForm({ ...form, manage_user_ids: ids })}
                tagValue={form.manage_user_tags}
                onTagChange={(tags) => setForm({ ...form, manage_user_tags: tags })}
                allowTagSelection
                lockedIds={ownerId ? [ownerId] : undefined}
              />
            </div>
          )}

          {/* 通用备注（富文本）：创建/编辑均可填写；编辑模式可选择应用范围 */}
          <div className="grid gap-2 rounded-md border p-3">
            <div className="flex items-center justify-between gap-2">
              <Label className="text-sm font-medium">通用备注</Label>
              <span className="text-xs text-muted-foreground">所有可见用户可见</span>
            </div>
            <RichTextEditor
              value={form.common_remark_html}
              onChange={(html) => setForm({ ...form, common_remark_html: html })}
              placeholder="对所有可见用户展示的备注，支持加粗 / 列表等格式"
              minHeight={140}
            />
            {!isCreate && (
              <div className="grid gap-1.5 pt-1">
                <Label className="text-xs text-muted-foreground">应用范围</Label>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Button
                    type="button"
                    variant={form.common_remark_apply_scope === "latest" ? "default" : "outline"}
                    size="sm"
                    className="justify-start"
                    onClick={() =>
                      setForm({ ...form, common_remark_apply_scope: "latest" })
                    }
                  >
                    仅更新最新版备注
                  </Button>
                  <Button
                    type="button"
                    variant={form.common_remark_apply_scope === "all" ? "default" : "outline"}
                    size="sm"
                    className="justify-start"
                    onClick={() =>
                      setForm({ ...form, common_remark_apply_scope: "all" })
                    }
                  >
                    更新所有历史版本备注
                  </Button>
                </div>
              </div>
            )}
          </div>

          <DialogFooter className="sticky bottom-0 -mx-0.5 flex flex-col-reverse gap-3 border-t bg-background pt-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            {!isCreate && resource?.can_manage ? (
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 px-2 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
                  disabled={
                    (resource.version_count ?? resource.versions?.length ?? 1) <= 1 || deletionOpen
                  }
                  title={
                    (resource.version_count ?? resource.versions?.length ?? 1) <= 1
                      ? "仅剩 1 个版本，无法回退；如需清空请使用删除资源"
                      : undefined
                  }
                  onClick={handleRollback}
                >
                  回退上一版
                </Button>
                <span className="text-muted-foreground/40">·</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 px-2 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  disabled={deletionOpen}
                  onClick={handleDelete}
                >
                  删除资源
                </Button>
              </div>
            ) : (
              <span className="hidden sm:block" />
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => handleDialogOpenChange(false)}
                disabled={deletionOpen || mutation.isPending || titleSaving !== null}
              >
                取消
              </Button>
              <Button
                type="submit"
                disabled={mutation.isPending || deletionOpen || titleSyncChecking || extractingTitle || titleSaving !== null}
              >
                {(titleSyncChecking || mutation.isPending) && (
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                )}
                {titleSyncChecking ? "正在生成预览…" : mutation.isPending ? "提交中…" : isCreate ? "创建" : "保存"}
              </Button>
            </div>
          </DialogFooter>
        </form>
        )}
      </DialogContent>
    </Dialog>

    {resource && <ResourceDeletionDialog open={deletionOpen} onOpenChange={setDeletionOpen}
      resourceIds={[resource.id]} name={resource.name} mode={deletionMode}
      versionCount={resource.version_count ?? resource.versions?.length ?? 1}
      onSuccess={() => onOpenChange(false)} />}
    </>
  );
}
