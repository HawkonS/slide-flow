import * as React from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { ResourceImportWizard } from "@/components/resource/BatchSplitImportDialog";
import { Button } from "@/components/ui/button";
import { ApiError, api, iterateShow } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { forgetPendingImport, readPendingImport } from "@/lib/resourceImportLifecycle";
import {
  clearShowMergeImportContext,
  readShowMergeImportContext,
  rememberShowMergePendingPublication,
} from "@/lib/show-merge-import";
import { parseTags, type Show } from "@/lib/types";

/** 单页素材统一导入页面：关闭后返回资源列表。 */
export function ResourceImportPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const taskIdParam = Number(searchParams.get("task_id"));
  const taskId = Number.isInteger(taskIdParam) && taskIdParam > 0 ? taskIdParam : undefined;
  const mergeTargetParam = Number(searchParams.get("merge_target"));
  const mergeTargetId = Number.isInteger(mergeTargetParam) && mergeTargetParam > 0 ? mergeTargetParam : undefined;
  const mergeContext = readShowMergeImportContext(mergeTargetId);
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const mergeTargetQuery = useQuery({
    queryKey: ["show-detail", mergeTargetId, "merge-import-source"],
    queryFn: () => api<{ show: Show }>(`/api/shows/${mergeTargetId}`),
    enabled: Boolean(mergeContext),
    retry: false,
  });
  const mergeTarget = mergeTargetQuery.data?.show;
  const mergeTargetReady = Boolean(
    mergeContext
    && mergeTarget?.can_manage
    && mergeTarget.version_no === mergeContext.expectedLatestVersionNo
    && mergeTarget.version_no === (mergeTarget.latest_version_no ?? mergeTarget.version_no),
  );
  const initialMaterial = React.useMemo(() => {
    if (!mergeContext || !mergeTargetReady || !mergeTarget) return undefined;
    return {
      name: mergeTarget.name.slice(0, 120),
      subject: mergeTarget.subject ?? "",
      status: mergeTarget.status ?? "",
      tagList: parseTags(mergeTarget.tags ?? ""),
      visibilityScope: mergeTarget.visibility_scope,
      visibleUserIds: mergeTarget.visible_user_ids ?? [],
      visibleUserTags: mergeTarget.visible_user_tags ?? [],
      managementScope: mergeTarget.management_scope,
      manageUserIds: mergeTarget.manage_user_ids ?? [],
      manageUserTags: mergeTarget.manage_user_tags ?? [],
    };
  }, [mergeContext, mergeTarget, mergeTargetReady]);
  const [pending, setPending] = React.useState(() => readPendingImport(user?.id));
  const [checking, setChecking] = React.useState(false);
  const [acknowledged, setAcknowledged] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const [recovered, setRecovered] = React.useState(false);
  const [mergeRetrying, setMergeRetrying] = React.useState(false);
  const [mergeRetryError, setMergeRetryError] = React.useState("");
  const requestRef = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    if (user?.id === undefined || recovered) return;
    setPending(readPendingImport(user.id));
  }, [recovered, user?.id]);
  React.useEffect(() => () => { requestRef.current?.abort(); requestRef.current = null; }, []);
  const checkReceipt = async () => {
    if (!pending || requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 15_000);
    setChecking(true);
    try {
      const result = await api<{ status: string; created?: number; expires_at?: number }>(`/api/resource-import/${encodeURIComponent(pending.sessionId)}/result`, { signal: controller.signal, cache: "no-store" });
      if (controller.signal.aborted) return;
      if (result.status === "expired") {
        // No receipt and no live session means the commit never reached the
        // database, so the pointer is not protecting anything any more. Drop
        // it and let the operator start over without the manual check.
        forgetPendingImport(user?.id, pending.sessionId);
        setRecovered(true);
        setMessage("服务器没有这笔保存记录，已确认未保存。可以直接开始新的导入。");
        void queryClient.invalidateQueries({ queryKey: ["resources"] });
        return;
      }
      if (result.status === "completed" && Number.isInteger(result.created) && result.created === pending.slideCount) {
        forgetPendingImport(user?.id, pending.sessionId);
        setRecovered(true);
        setMessage(`已确认上次上传成功，共保存 ${result.created} 个单页素材，无需重复上传。`);
        void queryClient.invalidateQueries({ queryKey: ["resources"] });
      } else if (result.status === "pending" && typeof result.expires_at === "number") {
        const remainingMinutes = Math.max(0, Math.round((result.expires_at - Date.now() / 1000) / 60));
        setMessage(`服务器仍在处理上次保存，临时会话还剩约 ${remainingMinutes} 分钟，请稍后再次核对。不要直接重新上传同一批素材。`);
      } else {
        setMessage("服务器尚未返回完整保存回执，请稍后再次核对。不要直接重新上传同一批素材。");
      }
    } catch {
      if (requestRef.current === controller) setMessage(timedOut ? "保存结果查询超时，请稍后重试；不要重新提交同一批素材。" : "暂时无法取得保存回执；会话过期或网络失败不等于未保存，请先到素材库核对。");
    } finally {
      clearTimeout(timeout);
      if (requestRef.current === controller) {
        requestRef.current = null;
        setChecking(false);
      }
    }
  };
  const publishImportedToTarget = async (resourceIds: number[], pageVersions: number[]) => {
    if (!mergeContext) throw new Error("本次合并信息已失效");
    rememberShowMergePendingPublication(mergeContext.targetId, resourceIds, pageVersions);
    let result;
    try {
      result = await iterateShow(mergeContext.targetId, {
        name: mergeContext.versionName,
        change_note: mergeContext.changeNote,
        resource_ids: resourceIds,
        page_versions: pageVersions,
        expected_latest_version_no: mergeContext.expectedLatestVersionNo,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // 上一次发布可能已经成功，只是响应丢失。确认最新版本确实就是这次导入后再当作成功。
        try {
          const latest = (await api<{ show: Show }>(`/api/shows/${mergeContext.targetId}?version=latest`)).show;
          const samePages = latest.resources.length === resourceIds.length
            && latest.resources.every((page, index) => (
              page.id === resourceIds[index] && page.version_no === pageVersions[index]
            ));
          if (
            latest.version_no === mergeContext.expectedLatestVersionNo + 1
            && latest.name === mergeContext.versionName
            && latest.change_note === mergeContext.changeNote
            && samePages
          ) {
            clearShowMergeImportContext(mergeContext.targetId);
            toast.info(`检测到《${latest.name}》v${latest.version_no} 已发布成功`);
            navigate(`/shows/${latest.id}`);
            return;
          }
        } catch {
          // 保留原始冲突错误，让用户返回放映详情重新发起。
        }
      }
      throw error;
    }
    clearShowMergeImportContext(mergeContext.targetId);
    toast.success(`已将新内容发布为《${result.show.name}》v${result.show.version_no}`);
    void queryClient.invalidateQueries({ queryKey: ["shows"] });
    void queryClient.invalidateQueries({ queryKey: ["show-detail"] });
    void queryClient.invalidateQueries({ queryKey: ["home", "pins"] });
    void queryClient.invalidateQueries({ queryKey: ["home", "stats"] });
    navigate(`/shows/${result.show.id}`);
  };
  if (mergeTargetId && !mergeContext) {
    return (
      <section className="mx-auto grid w-full max-w-2xl gap-4 p-6">
        <h1 className="text-xl font-semibold">本次合并信息已失效</h1>
        <p className="text-sm text-muted-foreground">
          找不到要发布的放映版本信息。请返回放映详情，重新打开合并放映并填写变更说明。
        </p>
        <Button className="justify-self-start" variant="outline" onClick={() => navigate(`/shows/${mergeTargetId}`)}>
          返回放映详情
        </Button>
      </section>
    );
  }
  if (mergeContext && mergeTargetQuery.isLoading) {
    return <div className="flex h-full items-center justify-center gap-2 p-6 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在读取目标放映的素材信息…</div>;
  }
  if (mergeContext && (!mergeTargetReady || mergeTargetQuery.isError)) {
    return (
      <section className="mx-auto grid w-full max-w-2xl gap-4 p-6">
        <h1 className="text-xl font-semibold">无法继续上传替换</h1>
        <p className="text-sm text-muted-foreground">
          {mergeTargetQuery.isError ? "目标放映信息加载失败，请稍后重试。" : "目标放映已有新版本、已被删除或已不由你管理。请返回放映详情重新打开合并放映。"}
        </p>
        <Button className="justify-self-start" variant="outline" onClick={() => navigate(`/shows/${mergeContext.targetId}`)}>
          返回放映详情
        </Button>
      </section>
    );
  }
  if (mergeContext?.pendingPublication) {
    const pendingPublication = mergeContext.pendingPublication;
    return (
      <section className="mx-auto grid w-full max-w-2xl gap-4 p-6">
        <h1 className="text-xl font-semibold">页面已导入，尚待发布新版本</h1>
        <p className="text-sm text-muted-foreground">
          上次已经保存了 {pendingPublication.resourceIds.length} 页，不需要重新上传。继续后会把它们发布为
          《{mergeContext.targetName}》v{mergeContext.expectedLatestVersionNo + 1}。
        </p>
        {mergeRetryError && <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">{mergeRetryError}</p>}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            disabled={mergeRetrying}
            onClick={async () => {
              setMergeRetrying(true);
              setMergeRetryError("");
              try {
                await publishImportedToTarget(pendingPublication.resourceIds, pendingPublication.pageVersions);
              } catch (error) {
                setMergeRetryError(error instanceof Error ? error.message : "继续发布失败，请稍后重试");
              } finally {
                setMergeRetrying(false);
              }
            }}
          >
            {mergeRetrying && <Loader2 className="h-4 w-4 animate-spin" />}
            {mergeRetrying ? "正在发布…" : "继续发布新版本"}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={mergeRetrying}
            onClick={() => {
              clearShowMergeImportContext(mergeContext.targetId);
              navigate(`/shows/${mergeContext.targetId}`);
            }}
          >
            放弃本次发布
          </Button>
        </div>
      </section>
    );
  }
  if (pending && !taskId) return <section className="mx-auto grid w-full max-w-2xl gap-4 p-6">
    <h1 className="text-xl font-semibold">核对上次导入结果</h1>
    <p className="text-sm text-muted-foreground">浏览器记录了一次已发起的 {pending.slideCount} 页保存请求。为避免断网或刷新后重复创建素材，请先查询服务器回执；此页面不会重新提交保存。这条提醒会在 24 小时后自动失效。</p>
    {message && <p role="status" className="rounded-md border p-3 text-sm">{message}</p>}
    <div className="flex flex-wrap gap-2">
      {!recovered && <Button onClick={checkReceipt} disabled={checking}>{checking ? "正在核对…" : "查询上次保存结果"}</Button>}
      <Button variant="outline" onClick={() => navigate("/resources")}>返回素材库核对</Button>
    </div>
    {!recovered && <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={acknowledged} disabled={checking} onChange={(event) => setAcknowledged(event.target.checked)} />我已人工核对素材库，确认可以清除这条恢复提醒并开始其他导入</label>}
    <Button className="justify-self-start" variant="ghost" disabled={checking || (!recovered && !acknowledged)} onClick={() => { forgetPendingImport(user?.id, pending.sessionId); setPending(null); }}>开始新的导入</Button>
  </section>;
  return (
    <ResourceImportWizard
      ownerId={user?.id}
      taskId={taskId}
      importForShowAuthoring={Boolean(mergeContext)}
      initialMaterial={initialMaterial}
      publishDestination={mergeContext ? {
        showName: mergeContext.targetName,
        currentVersionNo: mergeContext.expectedLatestVersionNo,
        versionName: mergeContext.versionName,
        changeNote: mergeContext.changeNote,
      } : undefined}
      onPublishImported={mergeContext ? publishImportedToTarget : undefined}
      onTaskCreated={(createdTaskId) => {
        const next = new URLSearchParams(searchParams);
        if (createdTaskId === null) next.delete("task_id");
        else next.set("task_id", String(createdTaskId));
        setSearchParams(next, { replace: true });
      }}
      onSuccess={() => { void queryClient.invalidateQueries({ queryKey: ["resources"] }); }}
      onShowCreated={() => { void queryClient.invalidateQueries({ queryKey: ["shows"] }); }}
      onOpenChange={(open) => {
        if (!open) {
          queryClient.invalidateQueries({ queryKey: ["resources"] });
          navigate(mergeContext ? `/shows/${mergeContext.targetId}` : "/resources");
        }
      }}
    />
  );
}

export default ResourceImportPage;
