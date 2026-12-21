import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

import { cn } from "~/lib/utils";

const tabsTabVariants = cva(
  "[&_svg]:-mx-0.5 relative inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--control-radius)] border border-transparent font-medium outline-none transition-[color,background-color,box-shadow] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 aria-disabled:pointer-events-none aria-disabled:opacity-64 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      size: {
        compact: "rounded-md px-1.5 py-0.5 text-2xs [&_svg:not([class*='size-'])]:size-3",
        default:
          "h-8 px-2.5 text-sm sm:h-7 sm:text-xs [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5",
        sm: "h-7 px-[calc(--spacing(2)-1px)] text-sm sm:h-6 sm:text-xs [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5",
      },
      variant: {
        compact:
          "font-normal text-muted-foreground hover:bg-accent/60 hover:text-foreground data-active:bg-accent data-active:font-medium data-active:text-accent-foreground",
        default:
          "text-muted-foreground hover:bg-accent hover:text-foreground data-active:bg-secondary data-active:text-secondary-foreground data-active:hover:bg-secondary/90",
        segmented:
          "rounded-lg text-muted-foreground shadow-none transition-colors hover:bg-background/55 hover:text-foreground data-active:bg-background data-active:text-foreground data-active:shadow-xs/10 dark:hover:bg-input/32 dark:data-active:bg-input/72",
      },
    },
  },
);

const TabsListContext = React.createContext<VariantProps<typeof tabsTabVariants>>({
  size: "default",
  variant: "default",
});

function Tabs({ className, ...props }: TabsPrimitive.Root.Props) {
  return <TabsPrimitive.Root className={cn(className)} data-slot="tabs" {...props} />;
}

function TabsList({
  className,
  variant = "default",
  size = "default",
  activateOnFocus = true,
  children,
  ...props
}: TabsPrimitive.List.Props & VariantProps<typeof tabsTabVariants>) {
  const value = { size, variant };
  return (
    <TabsPrimitive.List
      activateOnFocus={activateOnFocus}
      className={cn(
        "inline-flex items-center",
        variant === "segmented" ? "gap-0.5 rounded-lg bg-input/40 p-0.5" : "gap-1",
        className,
      )}
      data-size={size}
      data-slot="tabs-list"
      data-variant={variant}
      {...props}
    >
      <TabsListContext value={value}>{children}</TabsListContext>
    </TabsPrimitive.List>
  );
}

function TabsTab({
  className,
  variant,
  size,
  ...props
}: TabsPrimitive.Tab.Props & VariantProps<typeof tabsTabVariants>) {
  const context = React.use(TabsListContext);
  const resolvedVariant = variant ?? context.variant;
  const resolvedSize = size ?? context.size;

  return (
    <TabsPrimitive.Tab
      className={cn(tabsTabVariants({ className, size: resolvedSize, variant: resolvedVariant }))}
      data-size={resolvedSize}
      data-slot="tabs-tab"
      data-variant={resolvedVariant}
      {...props}
    />
  );
}

function TabsPanel({ className, ...props }: TabsPrimitive.Panel.Props) {
  return (
    <TabsPrimitive.Panel
      className={cn(
        "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        className,
      )}
      data-slot="tabs-panel"
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsPanel, TabsTab };
