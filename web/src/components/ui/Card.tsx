import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "./cn";

const paddings = {
  none: "",
  xs: "p-3",
  sm: "p-4",
  md: "p-6",
  lg: "p-8",
};

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  title?: string;
  subtitle?: string;
  icon?: string;
  action?: ReactNode;
  padding?: keyof typeof paddings;
  hover?: boolean;
  elev?: boolean;
  children?: ReactNode;
}

export default function Card({
  children,
  title,
  subtitle,
  icon,
  action,
  padding = "md",
  hover = false,
  elev = false,
  className,
  ...props
}: CardProps) {
  return (
    <div
      className={cn(
        "bg-surface border border-border-subtle rounded-[14px]",
        elev ? "shadow-[var(--shadow-elev)]" : "shadow-[var(--shadow-soft)]",
        hover && "hover:shadow-[var(--shadow-warm)] hover:border-brand-500/30 transition-all cursor-pointer",
        paddings[padding],
        className
      )}
      {...props}
    >
      {(title || action) && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-3 min-w-0">
            {icon && (
              <div className="p-2 rounded-[10px] bg-bg text-text-muted shrink-0">
                <span className="material-symbols-outlined text-[20px]">{icon}</span>
              </div>
            )}
            <div className="min-w-0">
              {title && <h3 className="text-text-main font-semibold truncate">{title}</h3>}
              {subtitle && <p className="text-sm text-text-muted">{subtitle}</p>}
            </div>
          </div>
          {action && <div className="shrink-0 flex flex-wrap items-center gap-2">{action}</div>}
        </div>
      )}
      {children}
    </div>
  );
}
