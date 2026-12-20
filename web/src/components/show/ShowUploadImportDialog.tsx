import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";

import { ResourceImportWizard } from "@/components/resource/BatchSplitImportDialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAuth } from "@/lib/auth";

export interface ImportedShowPage {
  id: number;
  name: string;
}

interface ShowUploadImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (pages: ImportedShowPage[]) => void;
}

/**
 * 创建放映时上传新文件：沿用完整的单页导入向导（含查重），不在向导里
 * 再创建一份新放映。导入完成后把页面交还外层组合。
 */
export function ShowUploadImportDialog({
  open,
  onOpenChange,
  onImported,
}: ShowUploadImportDialogProps) {
  const queryClient = useQueryClient();
  const { user } = useAuth();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        hideClose
        className="h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-7xl gap-0 overflow-hidden rounded-lg p-5"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>上传新文件</DialogTitle>
          <DialogDescription>上传、检查并导入单页素材，完成后回到创建放映继续组合。</DialogDescription>
        </DialogHeader>
        {open && (
          <ResourceImportWizard
            importForShowAuthoring
            ownerId={user?.id}
            onOpenChange={onOpenChange}
            onSuccess={() => {
              void queryClient.invalidateQueries({ queryKey: ["resources"] });
            }}
            onResourcesImported={(pages) => {
              onImported(pages);
              onOpenChange(false);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
