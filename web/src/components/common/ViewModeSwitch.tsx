import { LayoutGrid, List } from "lucide-react";

import { cn } from "@/lib/utils";

interface ViewModeSwitchProps {
  value: "card" | "list";
  onChange: (value: "card" | "list") => void;
  label?: string;
}

/** Neutral segmented control: selected state uses a soft surface, not the CTA color. */
export function ViewModeSwitch({ value, onChange, label = "素材视图" }: ViewModeSwitchProps) {
  return (
    <div className="inline-flex h-8 shrink-0 items-center rounded-lg bg-muted p-0.5" role="group" aria-label={label}>
      {([
        ["card", LayoutGrid, "卡片视图"],
        ["list", List, "列表视图"],
      ] as const).map(([mode, Icon, text]) => {
        const active = value === mode;
        return (
          <button
            key={mode}
            type="button"
            title={text}
            aria-label={text}
            aria-pressed={active}
            onClick={() => onChange(mode)}
            className={cn(
              "inline-flex h-7 w-8 items-center justify-center rounded-md transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
            )}
          >
            <Icon className="h-[15px] w-[15px]" strokeWidth={active ? 2 : 1.75} />
          </button>
        );
      })}
    </div>
  );
}
