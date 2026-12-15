import * as React from "react";
import { AlertCircle, ImageIcon, Loader2, RefreshCw, Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { TemplateItem } from "@/lib/types";

interface ResourceTitleTemplatePickerProps {
  newTitle: string;
  templates: TemplateItem[] | null;
  loading: boolean;
  error: string | null;
  selectingTemplateId: number | null;
  saving: "only-name" | null;
  onSelect: (template: TemplateItem) => void;
  onRetryLoad: () => void;
  onBack: () => void;
  onSaveOnly: () => void;
}

/** Pick a standard template title placeholder when the source slide has none. */
export function ResourceTitleTemplatePicker({
  newTitle,
  templates,
  loading,
  error,
  selectingTemplateId,
  saving,
  onSelect,
  onRetryLoad,
  onBack,
  onSaveOnly,
}: ResourceTitleTemplatePickerProps) {
  const [search, setSearch] = React.useState("");
  const busy = loading || selectingTemplateId !== null || saving !== null;
  const filtered = React.useMemo(() => {
    const query = search.trim().toLowerCase();
    return (templates ?? []).filter((template) => !query
      || template.name.toLowerCase().includes(query)
      || (template.subject || "").toLowerCase().includes(query)
      || (template.series || "").toLowerCase().includes(query));
  }, [search, templates]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto px-0.5 pb-2">
        <div className="rounded-lg border border-amber-300 bg-amber-50/60 p-3 text-sm text-amber-950">
          <p className="flex items-center gap-2 font-medium">
            <AlertCircle className="h-4 w-4 shrink-0" />
            该页没有标准标题占位符
          </p>
          <p className="mt-1.5 text-xs leading-5">
            请从标准模板中选一个带标题占位符的标题样式。确认后会移除页面中识别到的旧标题并生成「{newTitle}」的预览，预览满意后再决定是否迭代。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="搜索标题模板"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索模板名称、主体或系列"
              className="h-8 pl-8 text-sm"
            />
          </div>
          <span className="shrink-0 text-xs text-muted-foreground">
            {templates ? `共 ${templates.length} 个标准模板` : "正在加载标准模板…"}
          </span>
        </div>

        {error && (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
            {error}
          </p>
        )}

        {loading ? (
          <div className="flex items-center justify-center gap-2 rounded-lg border border-dashed py-14 text-sm text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />正在加载标准模板…
          </div>
        ) : templates && templates.length === 0 ? (
          <div className="rounded-lg border border-dashed px-4 py-12 text-center text-sm text-muted-foreground">
            当前没有可见的标准模板，请先在「标准模板」中导入带标题占位符的模板。
          </div>
        ) : templates && filtered.length === 0 ? (
          <div className="rounded-lg border border-dashed px-4 py-12 text-center text-sm text-muted-foreground">
            没有匹配「{search.trim()}」的标准模板
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map((template) => {
              const selecting = selectingTemplateId === template.id;
              return (
                <button
                  key={template.id}
                  type="button"
                  aria-label={`选择标题模板 ${template.name}`}
                  onClick={() => onSelect(template)}
                  disabled={busy}
                  className={cn(
                    "group flex min-w-0 flex-col overflow-hidden rounded-lg border bg-card text-left transition",
                    "hover:border-primary/50 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    "disabled:cursor-wait disabled:opacity-60",
                    selecting && "border-primary/60 ring-1 ring-primary/30",
                  )}
                >
                  <div className="relative aspect-[16/9] w-full overflow-hidden bg-muted">
                    {template.preview_url ? (
                      <img
                        src={template.preview_url}
                        alt=""
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <span className="flex h-full w-full items-center justify-center text-muted-foreground">
                        <ImageIcon className="h-6 w-6 opacity-50" />
                      </span>
                    )}
                    {selecting && (
                      <span className="absolute inset-0 flex items-center justify-center bg-background/70">
                        <Loader2 className="h-5 w-5 animate-spin text-primary" />
                      </span>
                    )}
                  </div>
                  <div className="flex min-w-0 flex-col gap-0.5 px-2.5 py-2">
                    <span className="line-clamp-1 text-xs font-medium" title={template.name}>{template.name}</span>
                    <span className="truncate text-[11px] text-muted-foreground">
                      {[template.subject, template.series].filter(Boolean).join(" · ") || "标准模板"}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {error && !loading && templates && (
          <div>
            <Button type="button" variant="outline" size="sm" onClick={onRetryLoad} disabled={busy}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />重新加载模板
            </Button>
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-col-reverse gap-2 border-t bg-background pt-3 sm:flex-row sm:items-center sm:justify-between">
        <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-muted-foreground" onClick={onBack} disabled={busy}>
          返回修改
        </Button>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="text-xs text-muted-foreground">点击模板卡片生成预览</span>
          <Button type="button" variant="outline" onClick={onSaveOnly} disabled={busy}>
            {saving === "only-name" && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            仅改名称
          </Button>
        </div>
      </div>
    </div>
  );
}

