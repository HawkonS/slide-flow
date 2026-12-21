import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Loader2, Search } from "lucide-react";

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
import { FilterChip, type ChipOption } from "@/components/resource/filter-chips";
import { api } from "@/lib/api";
import type { TemplateItem } from "@/lib/types";
import { cn } from "@/lib/utils";

const TEMPLATE_PAGE_SIZE = 12;

export function TitleTemplatePickerDialog({
  open,
  onOpenChange,
  selectedId,
  onSelect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedId: number | null;
  onSelect: (template: TemplateItem) => void;
}) {
  const [search, setSearch] = React.useState("");
  const [debouncedSearch, setDebouncedSearch] = React.useState("");
  const [subject, setSubject] = React.useState("all");
  const [series, setSeries] = React.useState("all");
  const [page, setPage] = React.useState(1);

  React.useEffect(() => {
    if (!open) return;
    setSearch("");
    setDebouncedSearch("");
    setSubject("all");
    setSeries("all");
    setPage(1);
  }, [open]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  React.useEffect(() => {
    setPage(1);
  }, [debouncedSearch, subject, series]);

  const templatesQuery = useQuery({
    queryKey: ["templates", "title-correction-picker", debouncedSearch, subject, series, page],
    queryFn: () => api<{
      items: TemplateItem[];
      total: number;
      page: number;
      page_size: number;
      all_subjects?: string[];
      all_series?: string[];
    }>("/api/templates", {
      params: {
        page,
        page_size: TEMPLATE_PAGE_SIZE,
        search: debouncedSearch || undefined,
        subject: subject === "all" ? undefined : subject,
        series: series === "all" ? undefined : series,
      },
    }),
    enabled: open,
    staleTime: 30_000,
    placeholderData: (previousData) => previousData,
  });

  const items = templatesQuery.data?.items ?? [];
  const total = templatesQuery.data?.total ?? items.length;
  const totalPages = Math.max(1, Math.ceil(total / TEMPLATE_PAGE_SIZE));
  const visiblePage = Math.min(page, totalPages);

  React.useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);
  const subjectOptions = React.useMemo<ChipOption[]>(
    () => [{ value: "all", label: "全部" }, ...(templatesQuery.data?.all_subjects ?? []).map((item) => ({ value: item, label: item }))],
    [templatesQuery.data?.all_subjects],
  );
  const seriesOptions = React.useMemo<ChipOption[]>(
    () => [{ value: "all", label: "全部" }, ...(templatesQuery.data?.all_series ?? []).map((item) => ({ value: item, label: item }))],
    [templatesQuery.data?.all_series],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(860px,94vh)] max-w-5xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b px-6 py-4">
          <DialogTitle>选择标题样式模板</DialogTitle>
          <DialogDescription className="text-sm leading-6">
            按主体、系列筛选或搜索，找到后点击模板即可选中。
          </DialogDescription>
        </DialogHeader>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-6 py-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="搜索标题模板"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索模板名称、主体或系列"
              className="h-9 w-64 pl-8 text-sm"
            />
          </div>
          <FilterChip label="主体" options={subjectOptions} value={subject} onChange={setSubject} baseValue="all" compact />
          <FilterChip label="系列" options={seriesOptions} value={series} onChange={setSeries} baseValue="all" compact />
          <span className="ml-auto text-sm text-muted-foreground">共 {total} 个模板</span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {templatesQuery.isLoading ? (
            <p className="flex items-center justify-center gap-2 py-14 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />加载标准模板…
            </p>
          ) : templatesQuery.isError ? (
            <p role="alert" className="py-14 text-center text-sm text-destructive">标准模板加载失败</p>
          ) : items.length === 0 ? (
            <p className="py-14 text-center text-sm text-muted-foreground">没有符合条件的标准模板</p>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
              {items.map((template) => (
                <button
                  key={template.id}
                  type="button"
                  onClick={() => onSelect(template)}
                  aria-label={`选择标题模板 ${template.name}`}
                  aria-pressed={selectedId === template.id}
                  className={cn(
                    "overflow-hidden rounded-lg border bg-background text-left transition hover:border-primary/40 hover:shadow-sm",
                    selectedId === template.id && "border-primary ring-2 ring-primary/20",
                  )}
                >
                  <div className="aspect-video bg-muted">
                    {template.preview_url ? (
                      <img src={template.preview_url} alt="" loading="lazy" className="h-full w-full object-contain" />
                    ) : (
                      <span className="flex h-full items-center justify-center text-sm text-muted-foreground">无预览</span>
                    )}
                  </div>
                  <p className="truncate px-2.5 py-2 text-sm font-medium" title={template.name}>{template.name}</p>
                </button>
              ))}
            </div>
          )}
        </div>

        <DialogFooter className="shrink-0 border-t px-6 py-3">
          <span role="status" aria-live="polite" className="mr-auto text-sm text-muted-foreground">第 {visiblePage} / {totalPages} 页</span>
          <Button type="button" variant="outline" size="sm" disabled={page <= 1 || templatesQuery.isFetching} onClick={() => setPage((value) => Math.max(1, value - 1))}>
            <ChevronLeft className="h-4 w-4" />上一页
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={page >= totalPages || templatesQuery.isFetching} onClick={() => setPage((value) => Math.min(totalPages, value + 1))}>
            下一页<ChevronRight className="h-4 w-4" />
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>取消</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
