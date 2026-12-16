import * as React from "react";
import { Archive, ChevronDown, Download, Image, Loader2, Presentation } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { DownloadProgressState } from "@/components/common/DownloadProgress";
import { PngDownloadResolution, ResourceDownloadFormat } from "@/lib/fonts";
import { cn } from "@/lib/utils";

export const RESOURCE_PNG_RESOLUTIONS: { value: PngDownloadResolution; label: string; maxEdge: number }[] = [
  { value: "4k", label: "4K", maxEdge: 4096 },
  { value: "2k", label: "2K", maxEdge: 2048 },
  { value: "1080p", label: "1080p", maxEdge: 1920 },
  { value: "720p", label: "720p", maxEdge: 1280 },
];

interface ResourceDownloadFormatOptionsProps {
  disabled: boolean;
  activeFormat: ResourceDownloadFormat | null;
  progress: DownloadProgressState | null;
  resolution: PngDownloadResolution;
  onResolutionChange: (resolution: PngDownloadResolution) => void;
  onSelect: (format: ResourceDownloadFormat) => void;
  /** PNG 说明中“最长边”之前的名词，批量下载时用“所选预览图”区分。 */
  pngDescriptionPrefix?: string;
  archiveDescription?: string;
  /** 批量合并模式：一份 PPT 与字体包一起打包，且不提供只导出 PNG 的选项。 */
  merged?: boolean;
  showPng?: boolean;
}

export function ResourceDownloadFormatOptions({
  disabled,
  activeFormat,
  progress,
  resolution,
  onResolutionChange,
  onSelect,
  pngDescriptionPrefix = "预览图",
  archiveDescription = "包含 PPT、可用字体文件和缺失字体清单",
  merged = false,
  showPng = true,
}: ResourceDownloadFormatOptionsProps) {
  const resolutionLabel = RESOURCE_PNG_RESOLUTIONS.find((item) => item.value === resolution)?.label ?? "4K";
  const resolutionMaxEdge = RESOURCE_PNG_RESOLUTIONS.find((item) => item.value === resolution)?.maxEdge;

  return (
    <section className="grid gap-2" aria-label="下载格式">
      <DownloadOption
        icon={Presentation}
        title="PPT（内嵌字体）"
        detail="字体写入 PPT，需使用支持内嵌字体的软件"
        disabled={disabled}
        progress={activeFormat === "pptx-embedded" ? progress : null}
        onClick={() => onSelect("pptx-embedded")}
      />
      <DownloadOption
        icon={Presentation}
        title="PPT（非内嵌字体）"
        detail="文件更小，使用本机已安装的字体"
        disabled={disabled}
        progress={activeFormat === "pptx" ? progress : null}
        onClick={() => onSelect("pptx")}
      />
      <DownloadOption
        icon={Archive}
        title={merged ? "PPT + 字体包（ZIP）" : "压缩包（PPT + 字体包）"}
        detail={merged ? "包含合并后的 PPT、可用字体文件和缺失字体清单" : archiveDescription}
        disabled={disabled}
        progress={activeFormat === "zip" ? progress : null}
        onClick={() => onSelect("zip")}
      />

      {showPng && (
      <div className="flex overflow-hidden rounded-md">
        <Button
          variant="outline"
          className={cn(
            "relative h-auto min-h-[62px] flex-1 justify-start overflow-hidden rounded-r-none px-3 py-2.5 text-left",
            activeFormat === "png" && "border-primary/40 bg-primary/5",
          )}
          disabled={disabled}
          onClick={() => onSelect("png")}
        >
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <Image className="h-[18px] w-[18px]" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">PNG（{resolutionLabel}）</span>
            <span className="block text-xs font-normal text-muted-foreground">
              {activeFormat === "png" && progress
                ? "下载中 · " + progress.label
                : `${pngDescriptionPrefix}，最长边不超过 ${resolutionMaxEdge} px`}
            </span>
          </span>
          {activeFormat === "png" ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
          ) : (
            <Download className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          {activeFormat === "png" && progress && <InlineProgressBar progress={progress} />}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="icon"
              className="h-auto w-11 shrink-0 rounded-l-none border-l-0"
              disabled={disabled}
              aria-label="选择 PNG 清晰度"
              title="选择 PNG 清晰度"
            >
              <ChevronDown className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuLabel>PNG 清晰度</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup
              value={resolution}
              onValueChange={(value) => onResolutionChange(value as PngDownloadResolution)}
            >
              {RESOURCE_PNG_RESOLUTIONS.map((item) => (
                <DropdownMenuRadioItem key={item.value} value={item.value}>
                  <span>{item.label}</span>
                  <span className="ml-auto text-xs text-muted-foreground">最长边 {item.maxEdge} px</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      )}
    </section>
  );
}

function DownloadOption({
  icon,
  title,
  detail,
  disabled,
  progress,
  onClick,
}: {
  icon: React.ElementType<{ className?: string }>;
  title: string;
  detail: string;
  disabled: boolean;
  progress?: DownloadProgressState | null;
  onClick: () => void;
}) {
  const Icon = icon;
  return (
    <Button
      variant="outline"
      className={cn(
        "relative h-auto min-h-[62px] justify-start overflow-hidden px-3 py-2.5 text-left",
        progress && "border-primary/40 bg-primary/5",
      )}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Icon className="h-[18px] w-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs font-normal text-muted-foreground">
          {progress ? "下载中 · " + progress.label : detail}
        </span>
      </span>
      {progress ? (
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
      ) : (
        <Download className="h-4 w-4 shrink-0 text-muted-foreground" />
      )}
      {progress && <InlineProgressBar progress={progress} />}
    </Button>
  );
}

function InlineProgressBar({ progress }: { progress: DownloadProgressState }) {
  return (
    <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-primary/10">
      <span
        className={cn(
          "block h-full bg-primary transition-[width] duration-300",
          progress.percent == null && "animate-pulse",
        )}
        style={{
          width: progress.percent == null ? "36%" : String(Math.min(100, progress.percent)) + "%",
        }}
      />
    </span>
  );
}
