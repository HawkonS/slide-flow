import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import { useInsideDialogContent } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

const Popover = PopoverPrimitive.Root;
const PopoverTrigger = PopoverPrimitive.Trigger;
const PopoverAnchor = PopoverPrimitive.Anchor;

const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(
  (
    { className, align = "center", sideOffset = 4, onWheel, onTouchMove, ...props },
    ref,
  ) => {
    const insideDialog = useInsideDialogContent();

    return (
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={ref}
          align={align}
          sideOffset={sideOffset}
          className={cn(
            "z-50 w-72 rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
            className,
          )}
          {...props}
          onWheel={(event) => {
            // Dialog 的 RemoveScroll 以 DialogContent 作为 shard，会取消 portal 到
            // body 的弹层里的 wheel 滚动；阻止冒泡到 document，保留弹层原生滚动。
            if (insideDialog) event.stopPropagation();
            onWheel?.(event);
          }}
          onTouchMove={(event) => {
            if (insideDialog) event.stopPropagation();
            onTouchMove?.(event);
          }}
        />
      </PopoverPrimitive.Portal>
    );
  },
);
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor };
