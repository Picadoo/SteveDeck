import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";

const SIZES = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-lg",
  xl: "max-w-2xl",
  "2xl": "max-w-3xl",
  full: "max-w-[min(1200px,95vw)]",
} as const;

interface ModalStackEntry {
  id: symbol;
  panelRef: RefObject<HTMLDivElement | null>;
  prevFocused: HTMLElement | null;
}

// 弹窗叠放栈：支持从全屏 3D 弹窗上再开交互选择窗/箱子菜单，Escape 仅关闭最顶层弹窗，body overflow 在全部关闭后才恢复，并保证单调递增层级与精确焦点栈。
const openModalStack: ModalStackEntry[] = [];
let savedBodyOverflow: string | null = null;
let nextModalZ = 50;

export function getOpenModalCount(): number {
  return openModalStack.length;
}

export default function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  size = "md",
  zIndexClass = "z-50",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof SIZES;
  zIndexClass?: string;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const panelRef = useRef<HTMLDivElement>(null);
  const [modalZ, setModalZ] = useState(50);

  useLayoutEffect(() => {
    if (!open) return;
    if (openModalStack.length === 0) nextModalZ = 50;
    const assigned = nextModalZ;
    nextModalZ += 10;
    setModalZ(assigned);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const modalId = Symbol("modal");
    // 打开时记住触发焦点的元素，关闭后还焦——键盘/读屏用户不会被丢回页面顶部
    const prevFocused = document.activeElement as HTMLElement | null;
    openModalStack.push({ id: modalId, panelRef, prevFocused });
    window.dispatchEvent(new Event("stevedeck:modal-open"));
    if (openModalStack.length === 1) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    const onKey = (e: KeyboardEvent) => {
      if (openModalStack[openModalStack.length - 1]?.id !== modalId) return;
      if (e.key === "Escape") {
        onCloseRef.current();
        return;
      }
      // 焦点陷阱：Tab/Shift+Tab 在弹窗内循环，不穿透到弹窗底下的页面
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    // 打开后把焦点移进弹窗（仅当仍为栈顶弹窗时聚焦，防止异步后开弹窗被底层抢焦）
    const raf = requestAnimationFrame(() => {
      if (openModalStack[openModalStack.length - 1]?.id !== modalId) return;
      const panel = panelRef.current;
      if (!panel) return;
      const first = panel.querySelector<HTMLElement>(
        'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])',
      );
      (first ?? panel).focus();
    });
    return () => {
      document.removeEventListener("keydown", onKey);
      const wasTop = openModalStack[openModalStack.length - 1]?.id === modalId;
      const idx = openModalStack.findIndex((entry) => entry.id === modalId);
      if (idx >= 0) openModalStack.splice(idx, 1);
      if (openModalStack.length === 0) {
        nextModalZ = 50;
        document.body.style.overflow = savedBodyOverflow ?? "";
        savedBodyOverflow = null;
      }
      cancelAnimationFrame(raf);
      if (!wasTop) return;
      // 若下方仍有未关闭弹窗，把焦点归还到剩余栈顶弹窗；否则才还焦给触发元素
      const nextTop = openModalStack[openModalStack.length - 1];
      if (nextTop) {
        const topPanel = nextTop.panelRef.current;
        if (prevFocused && topPanel?.contains(prevFocused)) {
          prevFocused.focus();
        } else {
          topPanel?.focus();
        }
      } else if (prevFocused && document.contains(prevFocused)) {
        prevFocused.focus();
      }
    };
  }, [open]);

  if (!open) return null;
  // Portal 到 body：祖先容器一旦带 transform（如移动端侧栏抽屉的 translate-x 动画），
  // fixed 定位就会被锁进那个容器盒子里——从侧栏开的弹窗会被挤成侧栏宽的窄条。
  // 挂到 body 上彻底免疫，无论从哪个角落打开都是真·全屏居中。
  return createPortal(
    <div style={{ zIndex: modalZ }} className={cn("fixed inset-0 flex items-center justify-center p-4", zIndexClass)}>
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm animate-fade-in"
        onClick={onClose}
        aria-hidden
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={cn(
          "relative z-10 flex max-h-[88vh] w-full flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-2xl outline-none",
          "animate-modal-in",
          SIZES[size],
        )}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          <button type="button" onClick={onClose} aria-label="关闭" className="rounded-md p-1 text-muted transition-colors hover:bg-surface-2 hover:text-fg">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
        {footer && (
          <div className="flex shrink-0 justify-end gap-2 border-t border-border px-5 py-3">{footer}</div>
        )}
      </div>
    </div>,
    document.body,
  );
}
