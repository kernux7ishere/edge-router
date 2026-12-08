import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { cn } from "./cn";
import Button from "./Button";

const sizes = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-lg",
  xl: "max-w-xl",
  "2xl": "max-w-2xl",
  full: "max-w-4xl",
};

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The handful of DOM members this component needs. Declared structurally (not
 * via the DOM lib) because the same file is type-checked by the Workers
 * project, which has no DOM types.
 */
interface FocusableEl {
  focus?: (options?: { preventScroll?: boolean }) => void;
  hasAttribute?: (name: string) => boolean;
  getAttribute?: (name: string) => string | null;
}
/** Just the keyboard bits the focus trap reads (no DOM lib here). */
interface FocusKeyEvent {
  key?: string;
  shiftKey?: boolean;
  preventDefault?: () => void;
}

interface FocusableRoot {
  querySelectorAll?: (selector: string) => ArrayLike<unknown>;
  focus?: (options?: { preventScroll?: boolean }) => void;
  contains?: (node: unknown) => boolean;
}

const doc = (): {
  body?: { style?: { overflow?: string } };
  activeElement?: unknown;
  addEventListener?: (type: string, fn: (e: FocusKeyEvent) => void) => void;
  removeEventListener?: (type: string, fn: (e: FocusKeyEvent) => void) => void;
} | null => {
  const g = globalThis as unknown as { document?: unknown };
  return (g.document as never) ?? null;
};

/** Enabled, focusable elements inside `root`, in DOM order. */
function focusableElements(root: unknown): FocusableEl[] {
  const r = root as FocusableRoot | null;
  const found = r?.querySelectorAll?.(FOCUSABLE_SELECTOR);
  return (Array.from(found ?? []) as FocusableEl[]).filter((el) => {
    const node = el;
    return Boolean(node?.hasAttribute) && !node.hasAttribute!("inert") && node.getAttribute!("aria-hidden") !== "true";
  });
}

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof sizes;
  closeOnOverlay?: boolean;
  className?: string;
}

export default function Modal({
  isOpen,
  onClose,
  title,
  children,
  footer,
  size = "md",
  closeOnOverlay = true,
  className,
}: ModalProps) {
  // Keep the latest onClose in a ref so the Escape listener is registered once
  // per open state instead of on every render (callers pass inline closures).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const d = doc();
    if (!d?.body?.style) return;
    d.body.style.overflow = isOpen ? "hidden" : "";
    return () => {
      d.body!.style!.overflow = "";
    };
  }, [isOpen]);

  // P2-25: dialog focus management. Remember what was focused before opening,
  // move focus into the panel, keep Tab inside it, and hand focus back on close.
  // `unknown` (not `Element`) so the Workers project, which has no DOM lib,
  // can still check this file.
  const panelRef = useRef<unknown>(null);
  const previouslyFocusedRef = useRef<FocusableEl | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const active = doc()?.activeElement as FocusableEl | undefined;
    previouslyFocusedRef.current = active && typeof active.focus === "function" ? active : null;
    const panel = panelRef.current as FocusableRoot | null;
    const first = panel ? focusableElements(panel)[0] : null;
    // Fall back to the panel itself (tabIndex=-1) when it has no controls.
    (first ?? panel)?.focus?.({ preventScroll: true });
    return () => {
      previouslyFocusedRef.current?.focus?.({ preventScroll: true });
      previouslyFocusedRef.current = null;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleEscape = (e: FocusKeyEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    // Tab / Shift+Tab wrap inside the panel so focus never lands on the page
    // behind the overlay.
    const handleTab = (e: FocusKeyEvent) => {
      if (e.key !== "Tab") return;
      const panel = panelRef.current as FocusableRoot | null;
      if (!panel) return;
      const items = focusableElements(panel);
      if (items.length === 0) {
        e.preventDefault?.();
        panel.focus?.({ preventScroll: true });
        return;
      }
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      const active = doc()?.activeElement;
      const inside = panel.contains?.(active) ?? false;
      if (e.shiftKey) {
        if (active === firstEl || active === panel || !inside) {
          e.preventDefault?.();
          lastEl.focus?.();
        }
      } else if (active === lastEl || !inside) {
        e.preventDefault?.();
        firstEl.focus?.();
      }
    };
    const d = doc();
    d?.addEventListener?.("keydown", handleEscape);
    d?.addEventListener?.("keydown", handleTab);
    return () => {
      d?.removeEventListener?.("keydown", handleEscape);
      d?.removeEventListener?.("keydown", handleTab);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-[2px] fade-in"
        onClick={closeOnOverlay ? onClose : undefined}
      />
      <div
        ref={panelRef as unknown as RefObject<HTMLDivElement>}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={cn(
          "relative w-full bg-surface border border-border-subtle rounded-[14px] shadow-[var(--shadow-elev)] fade-in outline-none",
          sizes[size],
          className
        )}
      >
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border-subtle">
          <div className="flex items-center min-w-0">
            {title && <h2 className="text-base font-semibold text-text-main truncate">{title}</h2>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            title="Close"
            className="shrink-0 p-1.5 rounded-[10px] text-text-muted hover:bg-surface-2 hover:text-text-main transition-colors"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        <div className="p-6 max-h-[calc(85vh-100px)] overflow-y-auto custom-scrollbar">{children}</div>

        {footer && (
          <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-border-subtle">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export function ConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  title = "Confirm",
  message,
  confirmText = "Confirm",
  cancelText = "Cancel",
  variant = "danger",
  loading = false,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  variant?: "danger" | "primary";
  loading?: boolean;
}) {
  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={loading}>
            {cancelText}
          </Button>
          <Button variant={variant} onClick={onConfirm} loading={loading}>
            {confirmText}
          </Button>
        </>
      }
    >
      <p className="text-sm text-text-muted">{message}</p>
    </Modal>
  );
}
