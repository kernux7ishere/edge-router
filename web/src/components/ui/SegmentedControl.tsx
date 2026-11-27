import { cn } from "./cn";

export interface SegmentedOption {
  value: string;
  label: string;
  icon?: string;
}

export default function SegmentedControl({
  options,
  value,
  onChange,
  size = "md",
  className,
}: {
  options: SegmentedOption[];
  value: string;
  onChange: (value: string) => void;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const sizes = {
    sm: "h-7 text-xs",
    md: "h-9 text-sm",
    lg: "h-11 text-base",
  };

  return (
    <div className={cn("inline-flex items-center p-1 rounded-[10px] overflow-x-auto bg-surface-2", className)}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => onChange(option.value)}
          className={cn(
            "shrink-0 px-3.5 rounded-[8px] font-medium transition-all inline-flex items-center",
            sizes[size],
            value === option.value
              ? "bg-surface text-text-main shadow-sm"
              : "text-text-muted hover:text-text-main"
          )}
        >
          {option.icon && <span className="material-symbols-outlined text-[16px] mr-1.5">{option.icon}</span>}
          {option.label}
        </button>
      ))}
    </div>
  );
}
