import * as React from "react";
import { toast } from "sonner";
import { MissingResourceCleanupDialog } from "@/components/show/MissingResourceCleanupDialog";
import { RESOURCE_DELETION_EVENT, type DeletionResult } from "@/lib/resource-deletion";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useDetailReturn } from "@/lib/detail-navigation";
import {
  ArrowLeft,
  ArrowUpCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  ExternalLink,
  GitBranch,
  HardDriveDownload,
  Link2,
  LayoutGrid,
  Loader2,
  Lock,
  Maximize,
  MonitorPlay,
  Pencil,
  Play,
  TriangleAlert,
} from "lucide-react";

import { ShowDownloadDialog } from "@/components/show/ShowDownloadDialog";
import { ShowEditDialog } from "@/components/show/ShowEditDialog";
import ShowOfflineCacheDialog from "@/components/show/ShowOfflineCacheDialog";
import { ShowResourceRemarks } from "@/components/show/ShowResourceRemarks";
import { ShowShareDialog } from "@/components/show/ShowShareDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { RESOURCE_SCOPE_LABEL } from "@/lib/constants";
import { api, getShowVersions } from "@/lib/api";
import { playbackPageForPreview } from "@/lib/playback-start";
import { parseTags, type Show, type ShowResource, type ShowResourceAccessible, type ShowResourceInaccessible, type UpdateInfo } from "@/lib/types";
import { createClientId } from "@/lib/offline-session";

function formatDate(value: string | null | undefined) {
  if (!value) return "-";
  return new Date(value).toLocaleString("zh-CN");
}

function isAccessible(resource: ShowResource): resource is ShowResourceAccessible {
  return resource.accessible === true;
}

function InfoItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words text-sm font-medium text-foreground">{value}</dd>
    </div>
  );
}

function PageThumb({ resource, index, active, onClick, compact = false }: {
  resource: ShowResource;
  index: number;
  active: boolean;
  onClick: () => void;
  compact?: boolean;
}) {
  const thumb = isAccessible(resource) ? resource.preview_url || resource.original_preview_url : null;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`第 ${index + 1} 页${resource.name ? `：${resource.name}` : ""}`}
      aria-pressed={active}
      title={resource.name}
      className={[
        "group relative text-left transition-colors",
        compact
          ? `w-24 shrink-0 rounded-lg p-1 sm:w-28 ${active ? "bg-primary/5" : "hover:bg-muted"}`
          : `w-full overflow-hidden rounded-md border bg-muted ${active ? "border-primary ring-2 ring-primary/25" : "border-border/70 hover:border-primary/50"}`,
      ].join(" ")}
    >
      <div className={[
        "relative aspect-video overflow-hidden",
        compact ? `rounded-md border bg-background shadow-sm ${active ? "border-primary ring-1 ring-primary" : "border-border/80 group-hover:border-primary/40"}` : "",
      ].join(" ")}>
        {thumb ? (
          <img src={thumb} alt={resource.name} loading="lazy" decoding="async" draggable={false} className={`absolute inset-0 h-full w-full ${compact ? "object-contain" : "object-cover transition-transform group-hover:scale-[1.02]"}`} />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center text-muted-foreground"><Lock className="h-4 w-4" /></div>
        )}
        {!compact && <span className="absolute left-1.5 top-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-white">{index + 1}</span>}
      </div>
      {compact
        ? <span className={`block pt-1.5 text-center text-[11px] leading-4 tabular-nums ${active ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{index + 1}</span>
        : <div className="truncate px-2 py-1.5 text-[11px] font-medium" title={resource.name}>{resource.name}</div>}
    </button>
  );
}

function PageRail({ resources, activeIndex, onSelect, onOpenAll }: {
  resources: ShowResource[];
  activeIndex: number;
  onSelect: (index: number) => void;
  onOpenAll: () => void;
}) {
  const railRef = React.useRef<HTMLDivElement>(null);
  const railId = React.useId();
  const [scrollable, setScrollable] = React.useState({ left: false, right: false });

  React.useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const updateScrollState = () => {
      const left = rail.scrollLeft > 1;
      const right = rail.scrollLeft + rail.clientWidth < rail.scrollWidth - 1;
      setScrollable((previous) => previous.left === left && previous.right === right ? previous : { left, right });
    };
    updateScrollState();
    rail.addEventListener("scroll", updateScrollState, { passive: true });
    const observer = new ResizeObserver(updateScrollState);
    observer.observe(rail);
    return () => {
      rail.removeEventListener("scroll", updateScrollState);
      observer.disconnect();
    };
  }, [resources.length]);

  React.useEffect(() => {
    const rail = railRef.current;
    const selected = rail?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (!rail || !selected) return;
    const viewport = rail.getBoundingClientRect();
    const thumbnail = selected.getBoundingClientRect();
    // Reveal selections from the page picker without moving the document vertically.
    if (thumbnail.left < viewport.left + 4) {
      rail.scrollBy({ left: thumbnail.left - viewport.left - 4, behavior: "instant" });
    } else if (thumbnail.right > viewport.right - 4) {
      rail.scrollBy({ left: thumbnail.right - viewport.right + 4, behavior: "instant" });
    }
  }, [activeIndex, resources]);

  const scrollRail = (direction: -1 | 1) => {
    const rail = railRef.current;
    if (!rail) return;
    rail.scrollBy({
      left: direction * Math.max(96, rail.clientWidth * 0.8),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  };

  if (!resources.length) return null;
  return (
    <nav aria-label="放映页面导航" className="flex items-center gap-1.5 border-t bg-muted/25 px-2 py-2.5 sm:gap-3 sm:px-4">
      <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0 rounded-full text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-25" disabled={!scrollable.left} aria-label="向左滚动缩略图" aria-controls={railId} title="向左滚动缩略图" onClick={() => scrollRail(-1)}><ChevronLeft className="h-4 w-4" /></Button>
      <div className="relative min-w-0 flex-1">
        <div ref={railRef} id={railId} role="group" aria-label="页面缩略图" className="scrollbar-hide flex gap-2 overflow-x-auto overscroll-x-contain p-1">
          {resources.map((resource, index) => (
            <PageThumb key={`${resource.id}-${index}`} resource={resource} index={index} active={index === activeIndex} onClick={() => onSelect(index)} compact />
          ))}
        </div>
        {scrollable.left && <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-3 bg-gradient-to-r from-card to-transparent" />}
        {scrollable.right && <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 w-3 bg-gradient-to-l from-card to-transparent" />}
      </div>
      <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0 rounded-full text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-25" disabled={!scrollable.right} aria-label="向右滚动缩略图" aria-controls={railId} title="向右滚动缩略图" onClick={() => scrollRail(1)}><ChevronRight className="h-4 w-4" /></Button>
      <div className="flex shrink-0 items-center self-stretch border-l pl-1.5 sm:pl-3">
        <Button type="button" variant="ghost" size="sm" className="h-auto flex-col gap-1.5 rounded-lg px-2 py-2 text-muted-foreground hover:bg-background hover:text-foreground" aria-label="全部页面" title="全部页面" onClick={onOpenAll}><LayoutGrid className="h-4 w-4" /><span className="hidden text-[10px] sm:inline">全部页面</span></Button>
      </div>
    </nav>
  );
}

function AllPagesDialog({ open, onOpenChange, resources, activeIndex, onSelect }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resources: ShowResource[];
  activeIndex: number;
  onSelect: (index: number) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-5xl overflow-hidden p-0">
        <DialogHeader className="border-b px-6 py-4 pr-12"><DialogTitle className="flex items-center gap-2 text-base"><LayoutGrid className="h-4 w-4 text-muted-foreground" />全部页面</DialogTitle><DialogDescription>点击页面即可快速切换当前预览。</DialogDescription></DialogHeader>
        <div className="max-h-[calc(90vh-86px)] overflow-y-auto p-5">
          {resources.length ? <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">{resources.map((resource, index) => <PageThumb key={`${resource.id}-${index}`} resource={resource} index={index} active={index === activeIndex} onClick={() => { onSelect(index); onOpenChange(false); }} />)}</div> : <div className="rounded-lg border border-dashed px-4 py-10 text-center text-sm text-muted-foreground">暂无放映页面</div>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ShowRemarksPanel({ show, resource }: { show: Show; resource: ShowResource | null }) {
  return (
    <section className="rounded-lg border bg-card p-3 shadow-sm">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">资源准备</h2>
        <span className="text-[10px] text-muted-foreground">点击卡片编辑</span>
      </div>
      {resource && isAccessible(resource) ? (
        <div className="space-y-3">
          <ShowResourceRemarks showId={show.id} resource={resource} />
        </div>
      ) : (
        <div className="flex items-start gap-2 text-xs leading-5 text-muted-foreground">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" />当前页面的资源不可访问，无法查看或编辑备注。
        </div>
      )}
    </section>
  );
}

function VersionUpgradeHint({ count, onClick }: { count: number; onClick?: () => void }) {
  const className = "inline-flex h-6 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-amber-300/70 bg-amber-50 px-2 text-[11px] font-medium text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/30 dark:text-amber-200";
  if (!onClick) return (
    <span className={className} title={`有 ${count} 页资源可以升级，请联系放映管理者处理`}>
      <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{count} 页可升级
    </span>
  );
  return (
    <Button type="button" variant="ghost" size="sm" className={`${className} cursor-pointer hover:bg-amber-100 hover:text-amber-900 dark:hover:bg-amber-950/60 [&_svg]:size-3.5`} title={`查看并升级 ${count} 页资源`} aria-label={`升级 ${count} 页资源`} onClick={onClick}>
      <ArrowUpCircle aria-hidden="true" />升级 {count} 页<ChevronRight className="-mr-1" aria-hidden="true" />
    </Button>
  );
}

export function ShowDetailPage() {
  const navigate = useNavigate();
  const returnToList = useDetailReturn("/manage/shows");
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { id } = useParams();
  const addressId = Number(id);
  const validId = Number.isSafeInteger(addressId) && addressId > 0;
  const versionParam = searchParams.get("version");
  const followsLatest = versionParam === null;
  const requestedVersionNo = versionParam !== null && /^[1-9]\d*$/.test(versionParam)
    && Number.isSafeInteger(Number(versionParam)) ? Number(versionParam) : null;
  const validVersion = followsLatest || requestedVersionNo !== null;
  const selectVersion = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value === "latest") next.delete("version");
    else next.set("version", value);
    const search = next.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : "", hash: location.hash }, { preventScrollReset: true, state: location.state });
  };
  const [activeIndex, setActiveIndex] = React.useState(0);
  const [allPagesOpen, setAllPagesOpen] = React.useState(false);
  const [downloadOpen, setDownloadOpen] = React.useState(false);
  const [offlineCacheOpen, setOfflineCacheOpen] = React.useState(false);
  const [shareOpen, setShareOpen] = React.useState(false);
  const [editOpen, setEditOpen] = React.useState(false);
  const [cleanupOpen, setCleanupOpen] = React.useState(false);
  const [failedPreview, setFailedPreview] = React.useState<string | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ["show-detail", addressId, versionParam],
    queryFn: () => api<{ show: Show }>(`/api/shows/${addressId}`, { params: { version: versionParam ?? "latest" }, cache: "no-store" }),
    enabled: validId && validVersion,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const show = data?.show ?? null;
  const showId = show?.id ?? addressId;
  const pageCount = show?.resources?.length ?? 0;
  const isLatestVersion = !!show && show.version_no === (show.latest_version_no ?? show.version_no);
  const { data: versionsData } = useQuery({ queryKey: ["shows", showId, "versions"], queryFn: () => getShowVersions(showId), enabled: validId && !!show, staleTime: 0 });
  const { data: updatesData } = useQuery({ queryKey: ["shows", showId, "check-updates"], queryFn: () => api<{ updates: UpdateInfo[] }>(`/api/shows/${showId}/check-updates`), enabled: validId && !!show, staleTime: 30_000 });
  React.useEffect(() => { setActiveIndex(0); setEditOpen(false); }, [showId]);
  React.useEffect(() => {
    const changed = (event: Event) => {
      const result = (event as CustomEvent<DeletionResult>).detail;
      if (result.deleted_show_ids.includes(showId)) {
        toast.info("该放映已因页面清空而删除"); navigate("/manage/shows", { replace: true });
      } else if (result.affected_show_ids.includes(showId) && result.reference_action === "remove") setActiveIndex(0);
    };
    window.addEventListener(RESOURCE_DELETION_EVENT, changed);
    return () => window.removeEventListener(RESOURCE_DELETION_EVENT, changed);
  }, [showId, navigate]);
  React.useEffect(() => { setActiveIndex(index => Math.min(index, Math.max(0, (data?.show.resources.length ?? 0) - 1))); }, [data?.show.resources.length]);

  React.useEffect(() => {
    if (!pageCount) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest(
        'input, textarea, select, [role="textbox"], [role="combobox"], [role="slider"], [role="spinbutton"], [role="menu"], [role="listbox"], [role="tablist"], [role="radiogroup"]',
      ))) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      const direction = event.key === "ArrowRight" ? 1 : -1;
      setActiveIndex(index => Math.max(0, Math.min(pageCount - 1, index + direction)));
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [pageCount]);


  if (!validId) return <ErrorState title="放映不存在" onBack={returnToList} />;
  if (!validVersion) return <VersionError title="版本参数无效" description="请使用 ?version=版本号，例如 ?version=2。" onLatest={() => selectVersion("latest")} />;
  if (isLoading) return <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin" />加载放映详情…</div>;
  if (!show && !followsLatest && (error as { status?: number } | null)?.status === 404) return <VersionError title="版本不存在" description={`该放映的 v${requestedVersionNo} 不存在或已删除。`} onLatest={() => selectVersion("latest")} />;
  if (!show) { const status = (error as { status?: number } | null)?.status; return <ErrorState title={status === 403 ? "没有查看权限" : "放映不存在或加载失败"} onBack={returnToList} />; }

  const resources = show.resources ?? [];
  const missingCount = resources.filter(resource => !resource.accessible && resource.unavailable_reason).length;
  const playbackBlocked = missingCount > 0 || !resources.some(resource => resource.accessible && !resource.hidden);
  const activeResource = resources[activeIndex] ?? null;
  const previewUrl = activeResource && isAccessible(activeResource) ? activeResource.original_preview_url || activeResource.preview_url : null;
  const activeSinglePageHref = activeResource && isAccessible(activeResource) && activeResource.detail_token
    ? `/resources/${encodeURIComponent(activeResource.detail_token)}?version=${activeResource.version_no}`
    : null;
  const versions = [...(versionsData?.versions ?? [])].sort((a, b) => b.version_no - a.version_no);
  const versionOptions = versions.length ? versions : [{ id: show.id, version_no: show.version_no, name: show.name, change_note: show.change_note || "", resource_count: resources.length, created_at: show.created_at, owner: show.owner || { id: show.owner_id, username: "", name: null } }];
  const updates = updatesData?.updates ?? [];
  const tags = parseTags(show.tags);
  const openFullscreen = () => {
    const startPage = playbackPageForPreview(resources, activeIndex, true);
    const query = startPage !== null && startPage > 1 ? `?page=${startPage}` : "";
    window.open(`/shows/${show.id}/fullscreen${query}`, "_blank", "popup=yes,width=1920,height=1080");
  };
  const openPresenter = () => {
    const session = createClientId();
    const params = new URLSearchParams({ playback_session: session });
    const startPage = playbackPageForPreview(resources, activeIndex, false);
    if (startPage !== null && startPage > 1) params.set("page", String(startPage));
    window.open(`/shows/${show.id}/display?${params.toString()}`, `slideflow-display-${session}`, "popup=yes,width=1920,height=1080");
    navigate(`/shows/${show.id}/present?${params.toString()}`);
  };

  return (
    <div className="min-h-full w-full pb-10">
      <MissingResourceCleanupDialog open={cleanupOpen} onOpenChange={setCleanupOpen} showId={showId} />
      {(missingCount > 0 || resources.length === 0) && <section role="alert" className="my-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:bg-amber-950/30 dark:text-amber-100">
        <p>{missingCount > 0 ? "有 " + missingCount + " 页的素材或版本已不存在，请先清理失效页再播放或下载。" : "此放映没有页面，可添加素材或删除空放映。"}</p>
        {show.can_manage ? <Button size="sm" variant="outline" onClick={() => setCleanupOpen(true)}>{missingCount ? "清理失效页" : "删除空放映"}</Button> : <span>请联系放映管理者处理。</span>}
      </section>}

      <header className="flex min-w-0 flex-wrap items-center justify-between gap-3"><div className="flex min-w-0 items-center gap-2.5">
        <Button variant="ghost" size="icon" className="h-9 w-9 shrink-0" title="返回放映库" aria-label="返回放映库" onClick={returnToList}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h1 className="page-title max-w-full truncate">{show.name}</h1>
        <Badge variant="outline" className="text-xs">v{show.version_no}</Badge>
        {show.is_standard && <Badge variant="secondary" className="text-xs">标准放映</Badge>}
      </div><div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto"><div className="flex items-stretch"><Button size="sm" className="h-8 gap-1.5 rounded-r-none px-3" disabled={playbackBlocked} onClick={openFullscreen}><Play className="h-4 w-4" />放映</Button><DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" className="h-8 w-8 rounded-l-none border-l border-primary-foreground/25 px-0" aria-label="选择放映模式"><ChevronDown className="h-4 w-4" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end" className="w-36"><DropdownMenuItem disabled={playbackBlocked} onClick={openFullscreen}><Maximize className="h-4 w-4" />全屏放映</DropdownMenuItem><DropdownMenuItem disabled={playbackBlocked} onClick={openPresenter}><MonitorPlay className="h-4 w-4" />讲演放映</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div>{show.can_manage && <Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5" disabled={playbackBlocked} onClick={() => setShareOpen(true)}><Link2 className="h-4 w-4" />分享</Button>}<Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5" disabled={playbackBlocked} onClick={() => setDownloadOpen(true)}><Download className="h-4 w-4" />资源下载</Button><Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5" disabled={playbackBlocked} onClick={() => setOfflineCacheOpen(true)}><HardDriveDownload className="h-4 w-4" />离线缓存</Button>{show.can_manage && <Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5" onClick={() => navigate(`/shows/${show.id}/iterate`, { state: location.state })}><GitBranch className="h-4 w-4" />版本迭代{updates.length > 0 && <Badge variant="secondary" className="ml-0.5 h-5 px-1.5 text-[10px]">{updates.length}</Badge>}</Button>}{show.can_manage && <Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5" onClick={() => setEditOpen(true)}><Pencil className="h-4 w-4" />编辑信息</Button>}</div></header>
      <main className="min-w-0 pb-16 pt-5"><div className="grid min-w-0 gap-3 xl:grid-cols-[minmax(0,1fr)_340px]"><section className="min-w-0 overflow-hidden rounded-xl border bg-card shadow-sm xl:flex xl:min-h-0 xl:flex-col"><div className="flex h-12 items-center justify-between gap-2 border-b px-3 py-2 sm:px-4"><div className="flex min-w-0 items-center gap-2 overflow-hidden text-xs text-muted-foreground"><Eye className="h-4 w-4 shrink-0" /><span className="shrink-0 font-medium text-foreground">预览</span>{tags.map((tag) => <Badge key={tag} variant="outline" className="h-5 shrink-0 px-1.5 text-[10px] font-normal">{tag}</Badge>)}</div><div className="flex shrink-0 items-center gap-3"><span className="shrink-0 text-xs tabular-nums text-muted-foreground">第 <strong className="font-semibold text-foreground">{resources.length ? activeIndex + 1 : 0}</strong> / {resources.length} 页</span>{activeSinglePageHref && <Link to={activeSinglePageHref} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-primary hover:underline" title={`在新标签页打开第 ${activeIndex + 1} 页对应的单页素材（v${activeResource?.version_no ?? ""}）`} aria-label={`查看第 ${activeIndex + 1} 页对应的单页素材`}><ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />查看单页素材</Link>}</div></div><div className="relative aspect-video w-full overflow-hidden bg-slate-100 xl:min-h-0 xl:flex-1 xl:aspect-auto">{activeResource ? isAccessible(activeResource) ? previewUrl && failedPreview !== previewUrl ? <img src={previewUrl} onError={() => setFailedPreview(previewUrl)} alt={activeResource.name} decoding="async" className="absolute inset-0 h-full w-full object-contain" /> : <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">暂无预览图</div> : <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-muted text-muted-foreground"><Lock className="h-10 w-10" /><p className="text-sm font-medium">{(activeResource as ShowResourceInaccessible).unavailable_reason === "missing_resource" ? "素材已不存在" : (activeResource as ShowResourceInaccessible).unavailable_reason === "missing_version" ? "引用的素材版本已不存在" : "资源 #" + activeResource.id + " 无权限"}</p><p className="text-xs">管理者：{(activeResource as ShowResourceInaccessible).managers.map((manager) => manager.name || manager.username).join("、")}</p></div> : <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">暂无放映页面</div>}</div><nav aria-label="放映页面切换" className="flex h-14 items-center justify-between gap-2 border-t bg-card px-3 sm:px-4"><Button type="button" variant="outline" size="sm" className="shrink-0 gap-1.5" disabled={activeIndex <= 0} title="上一页" onClick={() => setActiveIndex((index) => Math.max(0, index - 1))}><ChevronLeft className="h-4 w-4" />上一页</Button><div role="status" aria-live="polite" className="min-w-0 text-center text-xs tabular-nums text-muted-foreground">{resources.length ? `${activeIndex + 1} / ${resources.length}` : "0 / 0"}</div><Button type="button" variant="outline" size="sm" className="shrink-0 gap-1.5" disabled={activeIndex >= resources.length - 1} title="下一页" onClick={() => setActiveIndex((index) => Math.min(resources.length - 1, index + 1))}>下一页<ChevronRight className="h-4 w-4" /></Button></nav><PageRail resources={resources} activeIndex={activeIndex} onSelect={setActiveIndex} onOpenAll={() => setAllPagesOpen(true)} /></section><aside className="flex min-w-0 flex-col gap-3"><section className="rounded-lg border bg-card p-3 shadow-sm"><div className="flex items-center justify-between gap-2"><div className="flex min-w-0 items-center gap-2"><h2 className="text-sm font-semibold">版本</h2>{updates.length > 0 && <VersionUpgradeHint count={updates.length} onClick={show.can_manage ? () => navigate(`/shows/${show.id}/iterate?tab=upgrade`, { state: location.state }) : undefined} />}</div><span className="inline-flex h-6 items-center rounded-full bg-muted px-2 text-[10px] font-medium text-muted-foreground">共 {versionOptions.length} 个版本</span></div><Select value={String(show.version_no)} onValueChange={selectVersion}><SelectTrigger className="mt-3 h-10 w-full border-border/70 bg-muted/30 px-3 text-sm font-medium hover:bg-muted/60" aria-label="切换放映版本"><SelectValue /></SelectTrigger><SelectContent>{versionOptions.map((version) => <SelectItem key={version.id} value={String(version.version_no)}>v{version.version_no}{version.version_no === (show.latest_version_no ?? show.version_no) ? " · 最新" : ""}{version.change_note ? ` · ${version.change_note}` : ""}</SelectItem>)}</SelectContent></Select><label className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground"><span>自动跟随最新版</span><Switch checked={followsLatest} onCheckedChange={(checked) => selectVersion(checked ? "latest" : String(show.version_no))} aria-label="自动跟随最新版" /></label><p className="mt-1 text-[11px] text-muted-foreground">{followsLatest ? "新版本发布后自动切换" : `已固定到 v${show.version_no}`}</p></section><section className="rounded-lg border bg-card p-3 shadow-sm"><div className="flex items-center justify-between gap-2"><h2 className="text-xs font-semibold">放映信息</h2><span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">{show.can_manage ? "可管理" : "只读"}</span></div><dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-3"><InfoItem label="主体" value={show.subject || "未设置"} /><InfoItem label="状态" value={show.status || "-"} /><InfoItem label="可见范围" value={RESOURCE_SCOPE_LABEL[show.visibility_scope] || show.visibility_scope} /><InfoItem label="管理范围" value={RESOURCE_SCOPE_LABEL[show.management_scope] || show.management_scope} /><InfoItem label="创建者" value={show.owner?.name || show.owner?.username || "-"} /><InfoItem label="页面数" value={`${resources.length} 页`} /></dl>{show.change_note && <p className="mt-3 border-t pt-3 text-xs leading-5 text-muted-foreground">变更说明：{show.change_note}</p>}<p className="mt-3 text-[10px] text-muted-foreground">更新于 {formatDate(show.updated_at)}</p></section><ShowRemarksPanel show={show} resource={activeResource} /></aside></div></main>
      <AllPagesDialog open={allPagesOpen} onOpenChange={setAllPagesOpen} resources={resources} activeIndex={activeIndex} onSelect={setActiveIndex} /><ShowShareDialog open={shareOpen} onOpenChange={setShareOpen} show={show} pageUrl={`${window.location.origin}${location.pathname}${location.search}${location.hash}`} followsLatest={followsLatest} />
      <ShowEditDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        show={show}
        tagSuggestions={tags}
        subjectSuggestions={show.subject ? [show.subject] : []}
      /><ShowDownloadDialog open={downloadOpen} onOpenChange={setDownloadOpen} show={show} /><ShowOfflineCacheDialog open={offlineCacheOpen} onOpenChange={setOfflineCacheOpen} show={show} />
    </div>
  );
}

function VersionError({ title, description, onLatest }: { title: string; description: string; onLatest: () => void }) {
  return <div className="mx-auto flex h-full w-full max-w-xl flex-col items-center justify-center gap-3 p-6 text-center"><Lock className="h-8 w-8 text-muted-foreground" /><h1 className="text-lg font-semibold">{title}</h1><p className="text-sm text-muted-foreground">{description}</p><Button variant="outline" onClick={onLatest}>查看最新版</Button></div>;
}

function ErrorState({ title, onBack }: { title: string; onBack: () => void }) {
  return <div className="mx-auto flex h-full w-full max-w-xl flex-col items-center justify-center gap-3 p-6 text-center"><div className="rounded-full bg-muted p-3"><Lock className="h-6 w-6 text-muted-foreground" /></div><h1 className="text-lg font-semibold">{title}</h1><Button variant="outline" onClick={onBack}><ArrowLeft className="mr-1.5 h-4 w-4" />返回放映库</Button></div>;
}

export default ShowDetailPage;
