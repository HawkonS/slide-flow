import * as React from "react";
import { Eye, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  libraryVisibilityLabel,
  useLibraryVisibility,
  useSaveLibraryVisibility,
  type LibraryVisibilityMode,
} from "@/lib/library-visibility";

interface LibraryVisibilityDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const OPTIONS: {
  mode: LibraryVisibilityMode;
  title: string;
  description: string;
}[] = [
  {
    mode: "self",
    title: "与我可见的一致",
    description:
      "只显示我创建的、公开的，以及明确分享给我或通过用户标签分享给我的单页素材和放映素材。",
  },
  {
    mode: "all",
    title: "管理员全部内容",
    description:
      "额外显示其他用户未向我开放的单页素材和放映素材。",
  },
];

/** 管理员素材库的浏览范围设置；只改变素材库，不改变权限。 */
export function LibraryVisibilityDialog({
  open,
  onOpenChange,
}: LibraryVisibilityDialogProps) {
  const { mode, isLoading, isError, refetch } = useLibraryVisibility();
  const save = useSaveLibraryVisibility();
  const [choice, setChoice] = React.useState<LibraryVisibilityMode>("self");
  const groupName = React.useId();
  const initialRadioRef = React.useRef<HTMLInputElement>(null);
  const cancelRef = React.useRef<HTMLButtonElement>(null);

  React.useEffect(() => {
    if (open && mode) setChoice(mode);
  }, [open, mode]);

  const saving = save.isPending;
  const canSave = Boolean(mode) && choice !== mode && !saving && !isError;

  const submit = async () => {
    if (!canSave) return;
    try {
      const result = await save.mutateAsync(choice);
      toast.success(`素材浏览范围已设为「${libraryVisibilityLabel(result.mode)}」`);
      onOpenChange(false);
    } catch (error) {
      toast.error((error as Error).message || "素材浏览范围保存失败，请稍后重试");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent
        className="max-w-lg"
        hideClose={saving}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (initialRadioRef.current ?? cancelRef.current)?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>素材浏览范围</DialogTitle>
          <DialogDescription>
            选择在「单页素材」和「放映素材」中看到哪些内容。此设置保存到当前账号，换设备或重新登录后仍生效。
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <div className="flex items-center gap-2 rounded-md border p-4 text-sm text-muted-foreground" role="status">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在读取当前设置…
          </div>
        ) : isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm" role="alert">
            <span>暂时无法读取当前设置，请重试。</span>
            <Button type="button" size="sm" variant="outline" onClick={() => { void refetch(); }}>
              <RefreshCw />重试
            </Button>
          </div>
        ) : (
          <fieldset className="grid gap-2">
            <legend className="sr-only">素材浏览范围</legend>
            {OPTIONS.map((option, index) => (
              <label
                key={option.mode}
                className="flex cursor-pointer items-start gap-3 rounded-md border p-3 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
              >
                <input
                  ref={index === 0 ? initialRadioRef : undefined}
                  type="radio"
                  name={groupName}
                  value={option.mode}
                  checked={choice === option.mode}
                  disabled={saving}
                  onChange={() => setChoice(option.mode)}
                  className="mt-1"
                />
                <span className="min-w-0">
                  <strong className="block text-sm font-medium">{option.title}</strong>
                  <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                    {option.description}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        )}

        <p className="text-xs leading-5 text-muted-foreground">
          只影响「单页素材」和「放映素材」的列表、数量和筛选，不改变管理权限。运营管理员与系统管理员在素材上具备相同的管理能力；系统升级、配置等系统管理能力仍只属于系统管理员。管理页面和选择器不随此设置筛选。
        </p>

        <DialogFooter>
          <Button ref={cancelRef} type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" disabled={!canSave} onClick={() => { void submit(); }}>
            {saving ? <><Loader2 className="animate-spin" />保存中…</> : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 素材库页头中持续显示当前范围，避免管理员忘记自己正在使用哪种视图。 */
export function LibraryVisibilityIndicator() {
  const { available, mode, isLoading, isError } = useLibraryVisibility();
  const [open, setOpen] = React.useState(false);
  if (!available) return null;

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-9 max-w-full gap-1.5"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Eye />
        <span className="truncate">
          {isLoading
            ? "读取浏览范围…"
            : isError || !mode
              ? "浏览范围读取失败"
              : `浏览范围：${libraryVisibilityLabel(mode)}`}
        </span>
      </Button>
      <LibraryVisibilityDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
