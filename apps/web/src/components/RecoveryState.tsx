import { AlertTriangleIcon, CircleAlertIcon, InfoIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "../lib/utils";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "./ui/empty";

export type RecoveryStateTone = "neutral" | "warning" | "destructive";

const iconToneClassName: Record<RecoveryStateTone, string> = {
  neutral: "text-muted-foreground",
  warning: "text-warning-foreground",
  destructive: "text-destructive-foreground",
};

const detailToneClassName: Record<RecoveryStateTone, string> = {
  neutral: "border-border bg-muted/40 text-muted-foreground",
  warning: "border-warning/30 bg-warning/8 text-warning-foreground",
  destructive: "border-destructive/30 bg-destructive/8 text-destructive-foreground",
};

function defaultIconForTone(tone: RecoveryStateTone): ReactNode {
  if (tone === "destructive") return <AlertTriangleIcon />;
  if (tone === "warning") return <CircleAlertIcon />;
  return <InfoIcon />;
}

export interface RecoveryStateProps extends Omit<ComponentProps<"div">, "title"> {
  readonly tone?: RecoveryStateTone;
  readonly size?: ComponentProps<typeof Empty>["size"];
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly detail?: string | undefined;
  readonly details?: ReactNode;
  readonly actionError?: ReactNode;
  readonly primaryAction?: ReactNode;
  readonly secondaryAction?: ReactNode;
}

export function RecoveryState({
  tone = "neutral",
  size = "default",
  icon,
  title,
  description,
  detail,
  details,
  actionError,
  primaryAction,
  secondaryAction,
  ...props
}: RecoveryStateProps) {
  const hasContent =
    Boolean(detail) ||
    Boolean(details) ||
    Boolean(actionError) ||
    Boolean(primaryAction) ||
    Boolean(secondaryAction);

  return (
    <Empty size={size} {...props}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <span className={cn("inline-flex items-center justify-center", iconToneClassName[tone])}>
            {icon ?? defaultIconForTone(tone)}
          </span>
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {description ? <EmptyDescription>{description}</EmptyDescription> : null}
      </EmptyHeader>
      {hasContent ? (
        <EmptyContent>
          {detail ? (
            <div
              className={cn(
                "w-full rounded-lg border px-3.5 py-2.5 text-left font-mono text-xs break-words",
                detailToneClassName[tone],
              )}
            >
              <code className="block whitespace-pre-wrap break-words">{detail}</code>
            </div>
          ) : null}
          {details ? (
            <div
              className={cn(
                "w-full rounded-lg border px-3.5 py-2.5 text-left text-xs",
                detailToneClassName[tone],
              )}
            >
              {details}
            </div>
          ) : null}
          {actionError ? (
            <div
              role="alert"
              className="w-full rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-left text-xs text-destructive-foreground"
            >
              {actionError}
            </div>
          ) : null}
          {primaryAction || secondaryAction ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              {primaryAction}
              {secondaryAction}
            </div>
          ) : null}
        </EmptyContent>
      ) : null}
    </Empty>
  );
}
