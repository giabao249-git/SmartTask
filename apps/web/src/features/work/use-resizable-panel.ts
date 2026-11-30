"use client";

import * as React from "react";

const STORAGE_KEY = "st.task_panel_width";
const DEFAULT_WIDTH = 520;
const MIN_WIDTH = 400;

export function useResizablePanel() {
  const [width, setWidth] = React.useState<number>(DEFAULT_WIDTH);
  const [isCompact, setIsCompact] = React.useState(false);
  const [isDragging, setIsDragging] = React.useState(false);

  // Khôi phục độ rộng đã lưu từ localStorage và tự co lại khi thu hẹp cửa sổ trình duyệt
  React.useEffect(() => {
    const syncViewport = () => {
      const vw = window.innerWidth;
      const compact = vw < 768;
      setIsCompact(compact);
      if (!compact) {
        const maxW = Math.max(MIN_WIDTH, Math.min(980, Math.floor(vw * 0.85)));
        setWidth((cur) => Math.max(MIN_WIDTH, Math.min(maxW, cur)));
      }
    };

    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (!isNaN(parsed) && parsed >= 380 && parsed <= 1200) {
          const maxW = Math.max(MIN_WIDTH, Math.min(980, Math.floor(window.innerWidth * 0.85)));
          setWidth(Math.max(MIN_WIDTH, Math.min(maxW, parsed)));
        }
      }
    } catch {
      /* ignore storage errors */
    }

    syncViewport();
    window.addEventListener("resize", syncViewport);
    return () => window.removeEventListener("resize", syncViewport);
  }, []);

  const handlePointerDown = React.useCallback(
    (e: React.PointerEvent) => {
      if (isCompact) return;
      e.preventDefault();
      setIsDragging(true);

      const startX = e.clientX;
      const startWidth = width;

      const onPointerMove = (moveEvent: PointerEvent) => {
        // Kéo sang trái (clientX nhỏ đi) -> tăng width
        const delta = startX - moveEvent.clientX;
        const maxW = Math.max(MIN_WIDTH, Math.min(980, Math.floor(window.innerWidth * 0.85)));
        const newWidth = Math.max(MIN_WIDTH, Math.min(maxW, startWidth + delta));
        setWidth(newWidth);
      };

      const onPointerUp = (upEvent: PointerEvent) => {
        const delta = startX - upEvent.clientX;
        const maxW = Math.max(MIN_WIDTH, Math.min(980, Math.floor(window.innerWidth * 0.85)));
        const finalWidth = Math.max(MIN_WIDTH, Math.min(maxW, startWidth + delta));
        setWidth(finalWidth);
        setIsDragging(false);

        try {
          localStorage.setItem(STORAGE_KEY, String(Math.round(finalWidth)));
        } catch {
          /* ignore storage errors */
        }

        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerUp);
      };

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerUp);
    },
    [width, isCompact],
  );

  const resetWidth = React.useCallback(() => {
    const maxW = typeof window !== "undefined" ? Math.max(MIN_WIDTH, Math.min(980, Math.floor(window.innerWidth * 0.85))) : DEFAULT_WIDTH;
    const next = Math.min(DEFAULT_WIDTH, maxW);
    setWidth(next);
    try {
      localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      /* ignore */
    }
  }, []);

  return {
    width,
    isCompact,
    panelWidth: isCompact ? "100%" : `${width}px`,
    isDragging,
    handlePointerDown,
    resetWidth,
  };
}
