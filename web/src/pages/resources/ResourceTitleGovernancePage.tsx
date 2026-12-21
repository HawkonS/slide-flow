import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  EyeOff,
  FileText,
  LayoutTemplate,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Type,
} from "lucide-react";
import { Link } from "react-router-dom";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ResourceTemplateRebuildDialog } from "@/components/resource/ResourceTemplateRebuildDialog";
import { ResourceTitleCorrectionDialog } from "@/components/resource/ResourceTitleCorrectionDialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

interface GovernanceItem {
  resource_id: number;
  current_name: string;
  extracted_title: string;
  status: string;
  flags: string[];
  needs_review: boolean;
  current_version_no: number;
  message: string;
  decision: "pending" | "confirmed" | "ignored";
  confirmed_name: string | null;
  decided_at: string | null;
  applied_name: string | null;
  applied_at: string | null;
  preview_url: string | null;
  original_preview_url: string | null;
}

interface GovernanceRun {
  id: number;
  status: "queued" | "running" | "ready" | "failed";
  total: number;
  completed: number;
  error_message: string;
  created_at: string;
  updated_at: string;
  items: GovernanceItem[];
}

const FLAG_LABELS: Record<string, string> = {
  short_title: "标题过短",
  generic_title: "常见通用标题",
  placeholder_like: "疑似占位符",
  numeric_title: "只有数字或符号",
  long_title: "标题过长",
  sentence_like: "疑似正文而不是标题",
  duplicate_candidate_title: "多页提取出相同标题",
};

type FilterMode = "pending" | "confirmed" | "ignored" | "applied" | "same";
const PAGE_SIZE = 12;
const QUERY_KEY = ["resource-title-governance", "latest"] as const;

function candidate(item: GovernanceItem) {
  return item.status === "would_rename" && !item.applied_at;
}

function canonicalConfirmedName(item: GovernanceItem) {
  return item.confirmed_name ?? item.extracted_title;
}

export function ResourceTitleGovernancePage() {
  const queryClient = useQueryClient();
  const [filter, setFilter] = React.useState<FilterMode>("pending");
  const [search, setSearch] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [drafts, setDrafts] = React.useState<Record<number, string>>({});
  const [previewItem, setPreviewItem] = React.useState<GovernanceItem | null>(null);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [batchConfirmOpen, setBatchConfirmOpen] = React.useState(false);
  const [rebuildOpen, setRebuildOpen] = React.useState(false);
  const [correctionItem, setCorrectionItem] = React.useState<GovernanceItem | null>(null);
  const [restartConfirmOpen, setRestartConfirmOpen] = React.useState(false);
  const [selectedPending, setSelectedPending] = React.useState<Set<number>>(() => new Set());
  const [decidingId, setDecidingId] = React.useState<number | null>(null);

  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => api<{ run: GovernanceRun | null }>("/api/resource-governance/title-runs/latest"),
    refetchInterval: (current) => {
      const status = current.state.data?.run?.status;
      return status === "queued" || status === "running" ? 1200 : false;
    },
  });
  const run = query.data?.run ?? null;
  const items = run?.items ?? [];

  const applyRunIfCurrent = (nextRun: GovernanceRun): boolean => {
    const cached = queryClient.getQueryData<{ run: GovernanceRun | null }>(QUERY_KEY)?.run;
    if (cached && cached.id !== nextRun.id) return false;
    queryClient.setQueryData(QUERY_KEY, { run: nextRun });
    return true;
  };

  const invalidateResourceCaches = () => {
    void queryClient.invalidateQueries({ queryKey: ["resources"] });
    void queryClient.invalidateQueries({ queryKey: ["resource-detail"] });
    void queryClient.invalidateQueries({ queryKey: ["resource"] });
    void queryClient.invalidateQueries({ queryKey: ["home", "stats"] });
    void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  };

  React.useEffect(() => {
    if (run?.id && run.status === "ready") {
      setDrafts(Object.fromEntries(
        run.items.filter(candidate).map((item) => [item.resource_id, canonicalConfirmedName(item)]),
      ));
    }
  }, [run?.id, run?.status]);

  React.useEffect(() => {
    if (!run?.id || run.status !== "ready") return;
    setDrafts((current) => {
      const next = { ...current };
      for (const item of run.items) {
        if (candidate(item) && next[item.resource_id] === undefined) {
          next[item.resource_id] = canonicalConfirmedName(item);
        }
      }
      return next;
    });
  }, [run?.id, run?.status, run?.items]);

  const startMutation = useMutation({
    mutationFn: () => api<{ run: GovernanceRun }>("/api/resource-governance/title-runs", { method: "POST" }),
    onSuccess: (result) => {
      queryClient.setQueryData(QUERY_KEY, { run: result.run });
      setDrafts({});
      setFilter("pending");
      setPage(1);
      toast.success("已开始读取原始 PPT 并提取标题");
    },
    onError: (error: Error) => toast.error(error.message || "无法开始名称提取"),
  });

  const decideMutation = useMutation({
    mutationFn: (input: { resourceId: number; action: "confirm" | "ignore" | "reset"; name?: string }) => api<{
      run: GovernanceRun;
    }>(`/api/resource-governance/title-runs/${run?.id}/items/${input.resourceId}`, {
      method: "PATCH",
      json: { action: input.action, name: input.name },
    }),
    onMutate: (input) => setDecidingId(input.resourceId),
    onSuccess: (result, input) => {
      if (!applyRunIfCurrent(result.run)) return;
      const updated = result.run.items.find((item) => item.resource_id === input.resourceId);
      if (updated && candidate(updated)) {
        setDrafts((current) => ({
          ...current,
          [input.resourceId]: updated.decision === "pending"
            ? updated.extracted_title
            : updated.confirmed_name ?? current[input.resourceId] ?? updated.extracted_title,
        }));
      }
      toast.success(input.action === "confirm" ? "已确认这个名称" : input.action === "ignore" ? "已忽略这条提取结果" : "已恢复为待确认");
    },
    onError: (error: Error) => toast.error(error.message || "处理提取结果失败"),
    onSettled: () => {
      setDecidingId(null);
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });

  const bulkDecisionMutation = useMutation({
    mutationFn: async (input: { action: "confirm" | "ignore"; items: Array<{ resource_id: number; name?: string }> }) => {
      let lastRun: GovernanceRun | null = null;
      let processed = 0;
      const processedIds: number[] = [];
      try {
        for (let offset = 0; offset < input.items.length; offset += 500) {
          const chunk = input.items.slice(offset, offset + 500);
          const part = await api<{ run: GovernanceRun }>(`/api/resource-governance/title-runs/${run?.id}/items/bulk`, {
            method: "POST",
            json: { action: input.action, items: chunk },
          });
          lastRun = part.run;
          processed += chunk.length;
          processedIds.push(...chunk.map((entry) => entry.resource_id));
          queryClient.setQueryData(QUERY_KEY, { run: part.run });
          setSelectedPending((current) => new Set([...current].filter((id) => !processedIds.includes(id))));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "批量操作失败";
        throw new Error(processed > 0 ? `已处理 ${processed}/${input.items.length} 条，其余失败：${message}` : message);
      }
      if (!lastRun) throw new Error("没有可处理的条目");
      return { run: lastRun };
    },
    onSuccess: (result, input) => {
      if (!applyRunIfCurrent(result.run)) return;
      setSelectedPending(new Set());
      setBatchConfirmOpen(false);
      toast.success(input.action === "confirm" ? `已确认所选 ${input.items.length} 条名称` : `已忽略所选 ${input.items.length} 条结果`);
    },
    onError: (error: Error) => toast.error(error.message || "批量操作失败"),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });

  const applyMutation = useMutation({
    mutationFn: async (resourceIds: number[]) => {
      let lastRun: GovernanceRun | null = null;
      const applied: number[] = [];
      let processed = 0;
      try {
        for (let offset = 0; offset < resourceIds.length; offset += 500) {
          const chunk = resourceIds.slice(offset, offset + 500);
          const part = await api<{ applied: number[]; run: GovernanceRun }>(
            `/api/resource-governance/title-runs/${run?.id}/apply`,
            { method: "POST", json: { resource_ids: chunk } },
          );
          lastRun = part.run;
          applied.push(...part.applied);
          processed += chunk.length;
          queryClient.setQueryData(QUERY_KEY, { run: part.run });
          void queryClient.invalidateQueries({ queryKey: ["resources"] });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "应用名称失败";
        throw new Error(processed > 0 ? `已应用 ${processed}/${resourceIds.length} 条，其余失败：${message}` : message);
      }
      if (!lastRun) throw new Error("没有可应用的条目");
      return { applied, run: lastRun };
    },
    onSuccess: (result) => {
      if (!applyRunIfCurrent(result.run)) return;
      setConfirmOpen(false);
      setFilter("applied");
      setPage(1);
      invalidateResourceCaches();
      toast.success(`已将 ${result.applied.length} 个已确认名称应用到素材`);
    },
    onError: (error: Error) => {
      invalidateResourceCaches();
      toast.error(error.message || "应用名称失败");
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });

  const pending = items.filter((item) => candidate(item) && item.decision === "pending");
  const confirmed = items.filter((item) => candidate(item) && item.decision === "confirmed");
  const ignored = items.filter((item) => candidate(item) && item.decision === "ignored");
  const applied = items.filter((item) => item.applied_at);
  const same = items.filter((item) => item.status === "same");
  const tabs: Array<{ id: FilterMode; label: string; count: number }> = [
    { id: "pending", label: "待确认", count: pending.length },
    { id: "confirmed", label: "已确认", count: confirmed.length },
    { id: "ignored", label: "已忽略", count: ignored.length },
    { id: "applied", label: "已应用", count: applied.length },
    { id: "same", label: "已一致", count: same.length },
  ];
  const sourceRows = filter === "pending" ? pending
    : filter === "confirmed" ? confirmed
      : filter === "ignored" ? ignored
        : filter === "applied" ? applied : same;
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const filtered = normalizedSearch
    ? sourceRows.filter((item) => (
      item.current_name.toLocaleLowerCase().includes(normalizedSearch)
      || item.extracted_title.toLocaleLowerCase().includes(normalizedSearch)
      || item.confirmed_name?.toLocaleLowerCase().includes(normalizedSearch)
      || item.applied_name?.toLocaleLowerCase().includes(normalizedSearch)
    ))
    : sourceRows;
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageRows = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  const selectedPendingItems = items.filter((item) => candidate(item) && item.decision === "pending" && selectedPending.has(item.resource_id));
  const batchConfirmationItems = selectedPendingItems.map((item) => ({
    resource_id: item.resource_id,
    name: (drafts[item.resource_id] ?? item.extracted_title).trim(),
    item,
  }));
  const batchReviewCount = batchConfirmationItems.filter((entry) => entry.item.needs_review).length;
  const working = run?.status === "queued" || run?.status === "running";
  const progress = run && run.total > 0 ? Math.min(100, Math.round((run.completed / run.total) * 100)) : 0;
  const hasUnappliedWork = items.some((item) => !item.applied_at && (
    item.decision !== "pending"
    || (candidate(item) && (drafts[item.resource_id] ?? canonicalConfirmedName(item)) !== canonicalConfirmedName(item))
  ));
  const canStart = !startMutation.isPending && !decideMutation.isPending && !bulkDecisionMutation.isPending
    && !applyMutation.isPending && !query.isFetching && !query.isError && !working;

  const requestStartExtraction = () => {
    if (hasUnappliedWork) setRestartConfirmOpen(true);
    else startMutation.mutate();
  };

  React.useEffect(() => {
    setPage(1);
  }, [filter, search]);

  React.useEffect(() => {
    setSelectedPending(new Set());
  }, [filter, search]);

  React.useEffect(() => {
    setSelectedPending((current) => {
      const allowed = new Set(pending.map((item) => item.resource_id));
      const next = new Set([...current].filter((id) => allowed.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [items]);

  const decide = (item: GovernanceItem, action: "confirm" | "ignore" | "reset") => {
    let name: string | undefined;
    if (action === "confirm") {
      name = (drafts[item.resource_id] ?? "").trim();
      if (!name) {
        toast.error("请填写要确认的素材名称");
        return;
      }
      if (name.length > 120) {
        toast.error("素材名称不能超过 120 个字符");
        return;
      }
    }
    decideMutation.mutate({ resourceId: item.resource_id, action, name });
  };

  return (
    <div className="page-shell">
      <div data-scroll-region="title-governance" className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <Button variant="ghost" size="icon" className="h-9 w-9 shrink-0" aria-label="返回单页素材" asChild>
            <Link to="/resources"><ArrowLeft className="h-4 w-4" /></Link>
          </Button>
          <div className="min-w-0 pt-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="page-title">名称提取</h1>
              {run?.status === "ready" && <Badge variant="outline">{run.total} 个素材</Badge>}
            </div>
            <p className="mt-1 max-w-3xl text-sm leading-5 text-muted-foreground">
              对照页面预览，逐条确认、纠正或忽略提取出的标题。只有“已确认”的名称会写入素材。
            </p>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 gap-1.5" disabled={!canStart} onClick={requestStartExtraction}>
          <RefreshCw className={cn("h-3.5 w-3.5", (startMutation.isPending || working) && "animate-spin")} />
          {run ? "重新提取" : "开始提取"}
        </Button>
      </header>

      {query.isLoading && (
        <div className="flex items-center justify-center gap-2 rounded-lg border p-12 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />加载治理记录…</div>
      )}
      {query.isError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
          <span>名称提取记录加载失败，请稍后重试。</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>重新加载</Button>
        </div>
      )}
      {!query.isLoading && !query.isError && !run && (
        <section className="flex flex-col items-center gap-3 rounded-lg border bg-card px-6 py-14 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary"><FileText className="h-6 w-6" /></span>
          <h2 className="text-base font-semibold">提取页面标题，逐条对照预览后确认</h2>
          <p className="max-w-xl text-sm text-muted-foreground">系统只给出建议名称并标记风险。每条结果都需要你查看预览后确认或忽略，不会自动确认。</p>
          <Button type="button" onClick={requestStartExtraction} disabled={startMutation.isPending}>
            {startMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}开始名称提取
          </Button>
        </section>
      )}
      {working && run && (
        <section className="space-y-3 rounded-lg border bg-card p-4" role="status" aria-live="polite">
          <div className="flex items-center justify-between gap-3 text-sm">
            <p className="flex items-center gap-2 font-medium"><Loader2 className="h-4 w-4 animate-spin" />正在读取原始 PPT 并提取标题…</p>
            <span className="tabular-nums text-muted-foreground">{run.completed} / {run.total}</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary transition-[width]" style={{ width: `${progress}%` }} /></div>
          <p className="text-xs text-muted-foreground">可以离开页面，提取在后台继续；回来后会接着显示最新进度。</p>
        </section>
      )}
      {run?.status === "failed" && (
        <section role="alert" className="space-y-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
          <p className="font-medium">名称提取失败：{run.error_message || "请重新尝试"}</p>
          <Button type="button" variant="outline" size="sm" onClick={requestStartExtraction} disabled={startMutation.isPending}>重新提取</Button>
        </section>
      )}

      {run?.status === "ready" && !query.isError && (
        <>
          <section className="overflow-hidden rounded-xl border bg-card shadow-sm">
            <div className="flex flex-wrap items-center gap-3 border-b bg-muted/20 px-4 py-3">
              <div role="group" aria-label="提取结果分类" className="flex flex-wrap items-center gap-1 rounded-lg bg-muted/70 p-1">
                {tabs.map((tab) => {
                  const active = filter === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFilter(tab.id)}
                      className={cn(
                        "flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors",
                        active ? "bg-background font-medium text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span>{tab.label}</span>
                      <span className={cn("min-w-5 rounded-full px-1.5 py-0.5 text-center text-[11px] tabular-nums", active ? "bg-primary/10 text-primary" : "text-muted-foreground/80")}>{tab.count}</span>
                    </button>
                  );
                })}
              </div>
              <div className="relative min-w-[220px] flex-1 sm:ml-auto sm:max-w-xs">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索原名称、提取标题或已确认名称" className="h-9 bg-background pl-8" aria-label="搜索名称提取结果" />
              </div>
            </div>

            {filter === "pending" && pending.length > 0 && (
              <div className={cn(
                "flex flex-wrap items-center gap-1.5 border-b px-4 py-2",
                selectedPendingItems.length > 0 ? "bg-primary/[0.035]" : "bg-background",
              )}>
                <span className="mr-1 text-xs text-muted-foreground">
                  已选 <span className="font-medium tabular-nums text-foreground">{selectedPendingItems.length}</span> / {pending.length}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => setSelectedPending(new Set(pageRows.filter((item) => item.decision === "pending").map((item) => item.resource_id)))}
                  disabled={pageRows.length === 0}
                >
                  选择本页（{pageRows.length}）
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => setSelectedPending(new Set(filtered.filter((item) => item.decision === "pending").map((item) => item.resource_id)))}
                  disabled={filtered.length === 0}
                >
                  {normalizedSearch ? "选择搜索结果" : "全选待确认"}（{filtered.length}）
                </Button>
                <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground" disabled={selectedPendingItems.length === 0} onClick={() => setSelectedPending(new Set())}>清空选择</Button>
                {selectedPendingItems.length > 0 && (
                  <div className="ml-auto flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={bulkDecisionMutation.isPending}
                      onClick={() => setBatchConfirmOpen(true)}
                    >
                      <Check className="h-3.5 w-3.5" />
                      确认所选（{selectedPendingItems.length}）
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={bulkDecisionMutation.isPending}
                      onClick={() => bulkDecisionMutation.mutate({
                        action: "ignore",
                        items: selectedPendingItems.map((item) => ({ resource_id: item.resource_id })),
                      })}
                    >
                      <EyeOff className="h-3.5 w-3.5" />
                      忽略所选（{selectedPendingItems.length}）
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={bulkDecisionMutation.isPending}
                      onClick={() => setRebuildOpen(true)}
                    >
                      <LayoutTemplate className="h-3.5 w-3.5" />
                      标准模板重做所选（{selectedPendingItems.length}）
                    </Button>
                  </div>
                )}
              </div>
            )}

            <ul className="divide-y">
              {pageRows.length === 0 ? (
                <li className="px-4 py-16 text-center text-sm text-muted-foreground">这个分类下没有素材</li>
              ) : pageRows.map((item) => {
                const editable = candidate(item) && !query.isError;
                const busy = decidingId === item.resource_id;
                return (
                  <li
                    key={item.resource_id}
                    className={cn(
                      "flex flex-wrap items-start gap-3 px-4 py-3.5 transition-colors min-[1280px]:flex-nowrap min-[1280px]:items-center",
                      item.applied_at ? "bg-emerald-50/40 dark:bg-emerald-950/10" : "hover:bg-muted/20",
                    )}
                  >
                    {item.decision === "pending" ? (
                      <div className="flex h-9 w-4 shrink-0 items-center justify-center">
                        <Checkbox
                          aria-label={`选择待确认素材 ${item.current_name}`}
                          checked={selectedPending.has(item.resource_id)}
                          onCheckedChange={(checked) => {
                            setSelectedPending((current) => {
                              const next = new Set(current);
                              if (checked === true) next.add(item.resource_id);
                              else next.delete(item.resource_id);
                              return next;
                            });
                          }}
                        />
                      </div>
                    ) : (
                      <span aria-hidden="true" className="hidden h-9 w-4 shrink-0 min-[1280px]:block" />
                    )}

                    <button
                      type="button"
                      className="group relative aspect-video w-[140px] shrink-0 self-start overflow-hidden rounded-lg border bg-muted text-left sm:w-40"
                      onClick={() => setPreviewItem(item)}
                      aria-label={`放大查看素材 ${item.resource_id} 的页面预览`}
                    >
                      {item.preview_url ? (
                        <img src={item.preview_url} alt={`${item.current_name} 页面预览`} loading="lazy" className="h-full w-full object-contain" />
                      ) : (
                        <span className="flex h-full items-center justify-center text-xs text-muted-foreground">没有页面预览</span>
                      )}
                      <span className="absolute inset-x-0 bottom-0 bg-black/55 px-2 py-1 text-center text-[11px] text-white opacity-0 transition group-hover:opacity-100">点击查看大图</span>
                    </button>

                    <div className="flex min-w-[180px] flex-1 flex-col self-stretch gap-1.5 min-[1280px]:w-[220px] min-[1280px]:flex-none">
                      <p className="truncate text-sm font-medium text-foreground" title={item.current_name}>
                        当前名称：{item.current_name || "（空名称）"}
                      </p>
                      {item.flags.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {item.flags.map((flag) => <Badge key={flag} variant="outline" className="border-border/70 bg-muted/30 text-[11px] font-normal text-muted-foreground">{FLAG_LABELS[flag] ?? flag}</Badge>)}
                        </div>
                      )}
                      <div className="mt-auto space-y-1">
                        <span className="whitespace-nowrap text-xs text-muted-foreground">素材 #{item.resource_id} · 当前 v{item.current_version_no}</span>
                        {item.message && item.status !== "would_rename" && <p className="text-xs text-muted-foreground">{item.message}</p>}
                      </div>
                    </div>

                    <div className="min-w-[240px] flex-1 space-y-1.5 min-[1280px]:min-w-0">
                      <label htmlFor={`confirmed-name-${item.resource_id}`} className="block text-xs leading-4 text-muted-foreground">
                        {editable ? "拟用名称" : "处理结果"}
                      </label>
                      {editable ? (
                        <Input
                          id={`confirmed-name-${item.resource_id}`}
                          value={drafts[item.resource_id] ?? canonicalConfirmedName(item)}
                          maxLength={120}
                          disabled={item.decision === "ignored" || busy}
                          onChange={(event) => setDrafts((current) => ({ ...current, [item.resource_id]: event.target.value }))}
                          className="h-9 w-full bg-background"
                        />
                      ) : (
                        <p className="flex h-9 items-center text-sm font-medium">{item.applied_name || item.extracted_title || item.message || "—"}</p>
                      )}
                    </div>

                    <div className="ml-auto flex shrink-0 flex-col items-stretch gap-1.5 min-[1280px]:ml-0">
                      {editable && (
                        <>
                          <span aria-hidden="true" className="text-xs leading-4 text-muted-foreground">操作</span>
                          <div className="flex flex-wrap items-center justify-end gap-1">
                          {item.decision !== "confirmed" && (
                            <Button type="button" size="sm" className="h-9 px-3" disabled={busy || item.decision === "ignored"} onClick={() => decide(item, "confirm")}>
                              {busy && decidingId === item.resource_id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                              确认使用
                            </Button>
                          )}
                          {item.decision === "confirmed" && (
                            <Button type="button" size="sm" variant="outline" className="h-9 px-3" disabled={busy || (drafts[item.resource_id] ?? "").trim() === item.confirmed_name} onClick={() => decide(item, "confirm")}>更新确认</Button>
                          )}
                          <Button type="button" size="sm" variant="ghost" className="h-9 px-2 text-muted-foreground hover:text-foreground" disabled={busy} onClick={() => setCorrectionItem(item)}>
                            <Type className="h-3.5 w-3.5" />
                            纠正页面标题
                          </Button>
                          {item.decision !== "ignored" && (
                            <Button type="button" size="sm" variant="ghost" className="h-9 px-2 text-muted-foreground hover:text-foreground" disabled={busy} onClick={() => decide(item, "ignore")}><EyeOff className="h-3.5 w-3.5" />忽略</Button>
                          )}
                          {item.decision === "ignored" && (
                            <Button type="button" size="sm" variant="outline" className="h-9 px-3" disabled={busy} onClick={() => decide(item, "reset")}><RotateCcw className="h-3.5 w-3.5" />恢复待确认</Button>
                          )}
                          </div>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>

            {totalPages > 1 && (
              <div className="flex items-center justify-end gap-2 border-t px-4 py-3">
                <Button type="button" variant="outline" size="sm" disabled={currentPage <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>上一页</Button>
                <span className="text-xs tabular-nums text-muted-foreground">第 {currentPage} / {totalPages} 页</span>
                <Button type="button" variant="outline" size="sm" disabled={currentPage >= totalPages} onClick={() => setPage((value) => Math.min(totalPages, value + 1))}>下一页</Button>
              </div>
            )}
          </section>
        </>
      )}
      </div>

      {run?.status === "ready" && !query.isError && (
        <div role="region" aria-label="名称提取应用栏" className="mt-1 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border bg-card px-4 py-2.5 shadow-sm">
          <span className="text-sm text-muted-foreground">
            已确认 {confirmed.length} 条，待确认 {pending.length} 条，已忽略 {ignored.length} 条
          </span>
          <Button type="button" disabled={confirmed.length === 0 || applyMutation.isPending} onClick={() => setConfirmOpen(true)}>
            <CheckCircle2 className="h-4 w-4" />
            应用已确认名称{confirmed.length > 0 ? `（${confirmed.length}）` : ""}
          </Button>
        </div>
      )}

      <ResourceTemplateRebuildDialog
        open={rebuildOpen}
        onOpenChange={setRebuildOpen}
        targets={selectedPendingItems.map((item) => ({
          resource_id: item.resource_id,
          current_name: item.current_name,
          title: drafts[item.resource_id] ?? item.extracted_title,
          old_preview_url: item.original_preview_url || item.preview_url,
        }))}
        onCompleted={() => {
          setSelectedPending(new Set());
          invalidateResourceCaches();
        }}
      />

      {correctionItem && (
        <ResourceTitleCorrectionDialog
          open
          onOpenChange={(open) => { if (!open) setCorrectionItem(null); }}
          target={{
            resource_id: correctionItem.resource_id,
            current_name: correctionItem.current_name,
            extracted_title: correctionItem.extracted_title,
            suggested_title: drafts[correctionItem.resource_id] ?? canonicalConfirmedName(correctionItem),
            old_preview_url: correctionItem.original_preview_url || correctionItem.preview_url,
          }}
          onCompleted={() => {
            setSelectedPending(new Set());
            invalidateResourceCaches();
          }}
        />
      )}

      <Dialog open={restartConfirmOpen} onOpenChange={(open) => { if (!startMutation.isPending) setRestartConfirmOpen(open); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>重新提取会开始一份新的待确认列表</DialogTitle>
            <DialogDescription>
              尚未应用的确认、忽略状态和编辑中的草稿不会带入新结果。已经应用的名称会保留在素材中，不会被撤销。
            </DialogDescription>
          </DialogHeader>
          <p className="flex items-start gap-2 text-sm text-muted-foreground">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            如果需要保留当前确认，请先取消并点击“应用已确认名称”。
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={startMutation.isPending} onClick={() => setRestartConfirmOpen(false)}>取消</Button>
            <Button
              type="button"
              disabled={!canStart}
              onClick={() => {
                setRestartConfirmOpen(false);
                startMutation.mutate();
              }}
            >
              {startMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              确认重新提取
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={previewItem !== null} onOpenChange={(open) => { if (!open) setPreviewItem(null); }}>
        <DialogContent className="max-w-5xl">
          <DialogHeader>
            <DialogTitle>页面预览</DialogTitle>
            <DialogDescription>{previewItem?.current_name} · 当前名称与左侧原图按同一版本展示</DialogDescription>
          </DialogHeader>
          {previewItem && (
            <div className="space-y-3">
              <div className="flex max-h-[70vh] items-center justify-center overflow-hidden rounded-md border bg-muted">
                {previewItem.original_preview_url || previewItem.preview_url ? (
                  <img src={previewItem.original_preview_url || previewItem.preview_url || ""} alt={`${previewItem.current_name} 页面大图`} className="max-h-[70vh] w-full object-contain" />
                ) : <p className="p-16 text-sm text-muted-foreground">这个素材没有可用的页面预览</p>}
              </div>
              <p className="text-sm">提取标题：<span className="font-medium">{previewItem.extracted_title || "未提取到标题"}</span></p>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={batchConfirmOpen} onOpenChange={(open) => { if (!bulkDecisionMutation.isPending) setBatchConfirmOpen(open); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>批量确认所选名称</DialogTitle>
            <DialogDescription>将确认选中的 {batchConfirmationItems.length} 条待确认条目；确认后仍需点击“应用已确认名称”才会写入素材。</DialogDescription>
          </DialogHeader>
          {batchReviewCount > 0 && (
            <p role="alert" className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50/70 p-3 text-sm text-amber-950">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              其中 {batchReviewCount} 条被规则标记为需人工判断，请确认已经对照页面预览检查过名称。
            </p>
          )}
          <div className="max-h-64 space-y-1 overflow-y-auto rounded-md border bg-muted/20 p-3 text-sm">
            {batchConfirmationItems.slice(0, 10).map((entry) => (
              <p key={entry.resource_id} className="truncate"><span className="text-muted-foreground">{entry.item.current_name}</span> → <span className="font-medium">{entry.name}</span></p>
            ))}
            {batchConfirmationItems.length > 10 && <p className="text-xs text-muted-foreground">以及另外 {batchConfirmationItems.length - 10} 条</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={bulkDecisionMutation.isPending} onClick={() => setBatchConfirmOpen(false)}>取消</Button>
            <Button
              type="button"
              disabled={bulkDecisionMutation.isPending}
              onClick={() => {
                if (batchConfirmationItems.some((entry) => !entry.name)) {
                  toast.error("已选条目中有空名称，请填写后再批量确认");
                  return;
                }
                bulkDecisionMutation.mutate({
                  action: "confirm",
                  items: batchConfirmationItems.map((entry) => ({ resource_id: entry.resource_id, name: entry.name })),
                });
              }}
            >
              {bulkDecisionMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              确认所选 {batchConfirmationItems.length} 条
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmOpen} onOpenChange={(open) => { if (!applyMutation.isPending) setConfirmOpen(open); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>应用已确认名称</DialogTitle>
            <DialogDescription>将把 {confirmed.length} 条已经确认的拟用名称写入素材。没有确认或已忽略的条目不会修改。</DialogDescription>
          </DialogHeader>
          <div className="max-h-56 space-y-1 overflow-y-auto rounded-md border bg-muted/20 p-3 text-sm">
            {confirmed.slice(0, 8).map((item) => (
              <p key={item.resource_id} className="truncate"><span className="text-muted-foreground">{item.current_name}</span> → <span className="font-medium">{item.confirmed_name || item.extracted_title}</span></p>
            ))}
            {confirmed.length > 8 && <p className="text-xs text-muted-foreground">以及另外 {confirmed.length - 8} 条</p>}
          </div>
          <p className="flex items-start gap-2 text-xs text-muted-foreground"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />应用只改素材名称，不修改 PPT、页面版本、标签或权限。若素材在提取后已被改动，会整体取消并提示重新提取。</p>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={applyMutation.isPending} onClick={() => setConfirmOpen(false)}>取消</Button>
            <Button type="button" disabled={applyMutation.isPending} onClick={() => applyMutation.mutate(confirmed.map((item) => item.resource_id))}>
              {applyMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              {applyMutation.isPending ? "正在应用…" : `确认应用 ${confirmed.length} 条`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default ResourceTitleGovernancePage;
