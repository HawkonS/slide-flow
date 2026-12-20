const MERGE_IMPORT_PREFIX = "slide-flow.show-merge-import.";

export interface ShowMergeImportContext {
  targetId: number;
  targetName: string;
  expectedLatestVersionNo: number;
  versionName: string;
  changeNote: string;
  savedAt: string;
  pendingPublication?: {
    resourceIds: number[];
    pageVersions: number[];
  };
}

export type ShowMergeImportInput = Omit<ShowMergeImportContext, "savedAt">;

function storageKey(targetId: number) {
  return `${MERGE_IMPORT_PREFIX}${targetId}`;
}

/** 同一标签页内的导入任务、刷新恢复共用这份目标信息，不把长变更说明放进 URL。 */
export function saveShowMergeImportContext(input: ShowMergeImportInput): boolean {
  if (!Number.isInteger(input.targetId) || input.targetId <= 0) return false;
  if (!Number.isInteger(input.expectedLatestVersionNo) || input.expectedLatestVersionNo <= 0) return false;
  if (!input.changeNote.trim() || input.changeNote.length > 5000 || input.versionName.length > 200) return false;
  try {
    sessionStorage.setItem(storageKey(input.targetId), JSON.stringify({ ...input, savedAt: new Date().toISOString() }));
    return true;
  } catch {
    return false;
  }
}

export function readShowMergeImportContext(targetId?: number): ShowMergeImportContext | null {
  if (!targetId || !Number.isInteger(targetId) || targetId <= 0) return null;
  try {
    const raw = sessionStorage.getItem(storageKey(targetId));
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<ShowMergeImportContext>;
    if (
      value.targetId !== targetId
      || typeof value.targetName !== "string"
      || !Number.isInteger(value.expectedLatestVersionNo)
      || Number(value.expectedLatestVersionNo) <= 0
      || typeof value.versionName !== "string"
      || value.versionName.length > 200
      || typeof value.changeNote !== "string"
      || !value.changeNote.trim()
      || value.changeNote.length > 5000
    ) return null;
    const pending = value.pendingPublication;
    if (pending !== undefined) {
      if (
        !Array.isArray(pending.resourceIds)
        || !Array.isArray(pending.pageVersions)
        || pending.resourceIds.length !== pending.pageVersions.length
        || pending.resourceIds.length === 0
        || pending.resourceIds.some((id) => !Number.isInteger(id) || id <= 0)
        || pending.pageVersions.some((version) => !Number.isInteger(version) || version <= 0)
      ) return null;
    }
    return value as ShowMergeImportContext;
  } catch {
    return null;
  }
}

export function rememberShowMergePendingPublication(
  targetId: number,
  resourceIds: number[],
  pageVersions: number[],
): boolean {
  const context = readShowMergeImportContext(targetId);
  if (!context) return false;
  return saveShowMergeImportContext({
    ...context,
    pendingPublication: { resourceIds, pageVersions },
  });
}

export function clearShowMergeImportContext(targetId: number) {
  try {
    sessionStorage.removeItem(storageKey(targetId));
  } catch {
    // Session storage may be disabled after a successful publish; nothing to clear.
  }
}
