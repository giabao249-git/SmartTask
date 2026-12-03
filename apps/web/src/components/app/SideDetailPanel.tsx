"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useResizablePanel } from "@/features/work/use-resizable-panel";
import { cn } from "@/lib/utils";

export interface SideDetailPanelProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  children: React.ReactNode;
  showCloseButton?: boolean;
  contentClassName?: string;
}

/**
 * Panel trượt từ cạnh phải (cùng chuẩn với TaskDetailPanel bên Công việc):
 * không dùng lớp phủ tối (overlay đen), có thanh kéo co giãn độ rộng ở mép trái và đóng bằng phím Esc.
 */
export function SideDetailPanel({
  open,
  onClose,
  ariaLabel,
  children,
  showCloseButton = true,
  contentClassName,
}: SideDetailPanelProps) {
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => {
    setMounted(true);
  }, []);

  const panelRef = React.useRef<HTMLElement>(null);
  const { panelWidth, isDragging, handlePointerDown, resetWidth } = useResizablePanel();

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (
        document.querySelector(
          '[data-radix-popper-content-wrapper], [role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"]), [role="menu"]:not([data-state="closed"]), [role="listbox"]:not([data-state="closed"])',
        )
      ) {
        return;
      }
      onClose();
    };
    const onPointerDownOutside = (e: PointerEvent) => {
      if (isDragging) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      // Click trực tiếp vào thanh cảnh báo nổi hoặc toast thì không đóng SideDetailPanel
      if (target.closest('[data-burnout-floating="true"], [data-workload-floating="true"], [data-sonner-toaster]')) return;
      // Nếu đang có popover/select/dropdown/dialog đang mở thì click ra ngoài chỉ đóng overlay đó, không đóng SideDetailPanel
      if (
        document.querySelector(
          '[data-radix-popper-content-wrapper], [role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"]), [role="menu"]:not([data-state="closed"]), [role="listbox"]:not([data-state="closed"])',
        )
      ) {
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDownOutside);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDownOutside);
    };
  }, [open, isDragging, onClose]);

  if (!mounted) return null;

  return createPortal(
    <AnimatePresence>
      {open ? (
        <motion.aside
          ref={panelRef}
          key="side-detail-panel"
          initial={{ x: "100%", opacity: 0.8 }}
          animate={{ x: 0, opacity: 1 }}
          exit={{ x: "100%", opacity: 0.8 }}
          transition={{ type: "spring", damping: 30, stiffness: 350 }}
          style={{ width: panelWidth }}
          className="fixed inset-y-0 right-0 z-50 md:top-14 md:z-40 flex flex-col border-l border-border/80 bg-card/98 shadow-2xl backdrop-blur-md overflow-hidden max-w-full"
          aria-label={ariaLabel}
        >
          {/* Thanh kéo co giãn (Resizable Splitter Handle) ở mép trái — chỉ bật trên màn >= md */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Kéo để chỉnh độ rộng panel chi tiết"
            onPointerDown={handlePointerDown}
            onDoubleClick={resetWidth}
            className="hidden md:flex absolute -left-1.5 top-0 bottom-0 w-3 cursor-col-resize z-50 group items-center justify-center select-none"
            title="Kéo sang trái/phải để co giãn · Bấm đúp để đặt lại mặc định (520px)"
          >
            <div className="w-1 h-12 rounded-full bg-border/80 group-hover:bg-primary group-active:bg-primary transition-colors shadow-2xs" />
          </div>

          {/* Lớp màng vô hình ngăn bắt sự kiện khi đang kéo chuột */}
          {isDragging && (
            <div className="fixed inset-0 z-[60] cursor-col-resize select-none pointer-events-auto" />
          )}

          {showCloseButton && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute right-3 top-3 sm:right-4 sm:top-3.5 z-20 h-7 w-7 text-muted-foreground hover:text-foreground hover:bg-muted"
              onClick={onClose}
              aria-label="Đóng panel (Esc)"
              title="Đóng panel (Esc)"
            >
              <X className="h-4 w-4" />
            </Button>
          )}

          <div className={cn("flex-1 min-h-0 overflow-y-auto overscroll-contain", contentClassName)}>
            {children}
          </div>
        </motion.aside>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
