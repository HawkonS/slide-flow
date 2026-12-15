import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { GripVertical, Loader2 } from "lucide-react";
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
import { api } from "@/lib/api";
import type { Show } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface ShowSortDialogGroup {
  label: string;
  shows: Show[];
}

interface ShowSortDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  category: string;
  groups: ShowSortDialogGroup[];
  loading?: boolean;
  onSaved?: () => void;
}

type DragState =
  | { kind: "group"; label: string }
  | { kind: "show"; label: string; id: number };

/** 标准放映自定义排序：拖动二级标签分组和分组内放映。 */
export function ShowSortDialog({
  open,
  onOpenChange,
  category,
  groups,
  loading = false,
  onSaved,
}: ShowSortDialogProps) {
  const qc = useQueryClient();
  const [tree, setTree] = React.useState<ShowSortDialogGroup[]>([]);
  const [saving, setSaving] = React.useState(false);
  const dragRef = React.useRef<DragState | null>(null);
  const [draggingKey, setDraggingKey] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setTree(groups.map((group) => ({ ...group, shows: [...group.shows] })));
    }
  }, [open, groups]);

  const clearDrag = () => {
    dragRef.current = null;
    setDraggingKey(null);
  };

  const computeDropIndex = (container: HTMLElement, clientY: number): number => {
    const children = Array.from(
      container.querySelectorAll<HTMLElement>(":scope > [data-sort-item]"),
    ).filter((element) => !element.classList.contains("is-dragging"));
    for (let index = 0; index < children.length; index += 1) {
      const box = children[index].getBoundingClientRect();
      if (clientY < box.top + box.height / 2) return index;
    }
    return children.length;
  };

  const reorder = <T,>(items: T[], from: number, to: number): T[] => {
    if (from < 0 || from >= items.length) return items;
    const clamped = Math.max(0, Math.min(to, items.length - 1));
    if (clamped === from) return items;
    const next = items.slice();
    const [item] = next.splice(from, 1);
    next.splice(clamped, 0, item);
    return next;
  };

  const handleGroupDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== "group") return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const to = computeDropIndex(event.currentTarget, event.clientY);
    setTree((previous) => {
      const from = previous.findIndex((group) => group.label === drag.label);
      return reorder(previous, from, to);
    });
  };

  const handleShowDragOver = (
    event: React.DragEvent<HTMLDivElement>,
    label: string,
  ) => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== "show" || drag.label !== label) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    const to = computeDropIndex(event.currentTarget, event.clientY);
    setTree((previous) => previous.map((group) => {
      if (group.label !== label) return group;
      const from = group.shows.findIndex((show) => show.id === drag.id);
      return { ...group, shows: reorder(group.shows, from, to) };
    }));
  };

  const handleSave = async () => {
    const total = tree.reduce((count, group) => count + group.shows.length, 0);
    if (total === 0) {
      toast.error("暂无标准放映可排序");
      return;
    }
    setSaving(true);
    try {
      await api("/api/admin/shows/standard-order", {
        method: "PUT",
        json: {
          category,
          groups: tree.map((group) => ({
            label: group.label,
            show_ids: group.shows.map((show) => show.id),
          })),
        },
      });
      toast.success("排序已更新");
      await qc.invalidateQueries({ queryKey: ["shows"] });
      onSaved?.();
      onOpenChange(false);
    } catch (error) {
      toast.error((error as Error).message || "保存失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!saving) onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>排序</DialogTitle>
          <DialogDescription>
            拖动标签和放映调整顺序，保存后标准放映页默认按自定义顺序展示。
          </DialogDescription>
        </DialogHeader>
        <div
          className="max-h-[70vh] space-y-2 overflow-y-auto pr-1"
          onDragOver={handleGroupDragOver}
          onDrop={(event) => {
            if (dragRef.current?.kind === "group") event.preventDefault();
          }}
        >
          {loading ? (
            <div className="flex items-center justify-center py-10 text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />加载中…
            </div>
          ) : tree.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              暂无标准放映
            </div>
          ) : (
            tree.map((group) => {
              const groupKey = `group:${group.label}`;
              const isDraggingGroup = draggingKey === groupKey;
              return (
                <div
                  key={group.label}
                  data-sort-item="group"
                  className={cn(
                    "rounded-md border bg-muted/30 transition",
                    isDraggingGroup && "is-dragging opacity-50 ring-2 ring-primary",
                  )}
                >
                  <div
                    draggable
                    onDragStart={(event) => {
                      dragRef.current = { kind: "group", label: group.label };
                      setDraggingKey(groupKey);
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("text/plain", group.label);
                    }}
                    onDragEnd={clearDrag}
                    className="flex cursor-grab select-none items-center gap-2 border-b bg-muted/60 px-3 py-2 active:cursor-grabbing"
                  >
                    <GripVertical className="h-4 w-4 text-muted-foreground" />
                    <span className="text-xs text-muted-foreground">标签</span>
                    <strong className="truncate text-sm">{group.label}</strong>
                    <span className="ml-auto text-xs text-muted-foreground">
                      {group.shows.length} 个放映
                    </span>
                  </div>
                  <div
                    className="space-y-1 p-2"
                    onDragOver={(event) => handleShowDragOver(event, group.label)}
                    onDrop={(event) => {
                      if (dragRef.current?.kind === "show" && dragRef.current.label === group.label) {
                        event.preventDefault();
                        event.stopPropagation();
                      }
                    }}
                  >
                    {group.shows.map((show) => {
                      const showKey = `show:${group.label}:${show.id}`;
                      const isDraggingShow = draggingKey === showKey;
                      const pageCount = show.all_resource_ids?.length ?? show.resources.length;
                      return (
                        <div
                          key={show.id}
                          data-sort-item="show"
                          draggable
                          onDragStart={(event) => {
                            event.stopPropagation();
                            dragRef.current = { kind: "show", label: group.label, id: show.id };
                            setDraggingKey(showKey);
                            event.dataTransfer.effectAllowed = "move";
                            event.dataTransfer.setData("text/plain", show.name);
                          }}
                          onDragEnd={clearDrag}
                          className={cn(
                            "flex cursor-grab select-none items-center gap-2 rounded border bg-muted/30 px-2.5 py-1.5 text-xs transition active:cursor-grabbing",
                            isDraggingShow && "is-dragging opacity-50 ring-2 ring-primary",
                          )}
                        >
                          <GripVertical className="h-3.5 w-3.5 text-muted-foreground" />
                          <span className="truncate">{show.name}</span>
                          <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                            共 {pageCount} 页
                          </span>
                        </div>
                      );
                    })}
                    {group.shows.length === 0 && (
                      <div className="py-2 text-center text-[11px] text-muted-foreground">
                        拖到此处
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            取消
          </Button>
          <Button onClick={() => void handleSave()} disabled={saving || loading || tree.length === 0}>
            {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            保存排序
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
