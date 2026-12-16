import * as React from "react";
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
import type { DownloadProgressState } from "@/components/common/DownloadProgress";
import {
  downloadWithProgress,
  PngDownloadResolution,
  ResourceDownloadFormat,
  resourceDownloadUrl,
} from "@/lib/fonts";
import { Resource, ResourceVersion } from "@/lib/types";
import { ResourceDownloadFormatOptions } from "./ResourceDownloadFormatOptions";

export interface ResourceDownloadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resource: Resource | null;
  /** 调用入口已经选定的下载版本 */
  version: ResourceVersion | null;
}

export function ResourceDownloadDialog({
  open,
  onOpenChange,
  resource,
  version,
}: ResourceDownloadDialogProps) {
  const [resolution, setResolution] = React.useState<PngDownloadResolution>("4k");
  const [progress, setProgress] = React.useState<DownloadProgressState | null>(null);
  const [activeFormat, setActiveFormat] = React.useState<ResourceDownloadFormat | null>(null);

  React.useEffect(() => {
    if (open) {
      setResolution("4k");
    } else {
      setProgress(null);
      setActiveFormat(null);
    }
  }, [open, version]);

  const currentVersion = version;

  if (!resource || !currentVersion) return null;

  const runDownload = async (
    format: ResourceDownloadFormat,
    pngResolution: PngDownloadResolution = resolution,
  ) => {
    const url = resourceDownloadUrl(resource.id, currentVersion.id, format, pngResolution);
    const extension = format === "zip" ? "zip" : format === "png" ? "png" : "pptx";
    const suffix = format === "pptx-embedded" ? "_内嵌字体" : format === "png" ? `_${pngResolution}` : "";
    const fallbackName = `${resource.name}_v${currentVersion.version_no ?? ""}${suffix}.${extension}`;
    setActiveFormat(format);
    setProgress({ label: "准备下载…", percent: null });
    try {
      await downloadWithProgress(url, fallbackName, (percent, bytes) => {
        if (percent == null) {
          setProgress({ label: `${Math.round(bytes / 1024)} KB`, percent: null });
        } else {
          setProgress({ label: `${Math.round(percent)}%`, percent });
        }
      });
      toast.success("下载完成");
      onOpenChange(false);
    } catch (err) {
      toast.error((err as Error).message || "下载失败");
    } finally {
      setProgress(null);
      setActiveFormat(null);
    }
  };

  const downloading = progress != null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b px-6 py-5">
          <DialogTitle>选择下载格式</DialogTitle>
          <DialogDescription className="truncate">{resource.name}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 py-5">
          <ResourceDownloadFormatOptions
            disabled={downloading}
            activeFormat={activeFormat}
            progress={progress}
            resolution={resolution}
            onResolutionChange={setResolution}
            onSelect={(format) => void runDownload(format)}
          />
        </div>

        <DialogFooter className="border-t bg-muted/20 px-6 py-3">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={downloading}>
            取消
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
