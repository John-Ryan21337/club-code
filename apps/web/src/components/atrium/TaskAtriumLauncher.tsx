import type { EnvironmentId } from "@cafecode/contracts";
import { LayoutDashboardIcon } from "lucide-react";
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";

import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";

const TaskAtrium = lazy(() => import("./TaskAtrium"));
const TaskAtriumContext = createContext<(() => void) | null>(null);

export function TaskAtriumProvider({
  environmentId,
  children,
}: {
  environmentId: EnvironmentId | null;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const openAtrium = useCallback(() => setOpen(true), []);

  return (
    <TaskAtriumContext.Provider value={openAtrium}>
      {children}
      {open ? (
        <Suspense>
          <TaskAtrium initialEnvironmentId={environmentId} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </TaskAtriumContext.Provider>
  );
}

export function TaskAtriumLauncher() {
  const open = useContext(TaskAtriumContext);
  const { isMobile, setOpenMobile } = useSidebar();
  if (!open) return null;

  return (
    <SidebarMenuItem className="w-full group-data-[collapsible=icon]:w-auto">
      <SidebarMenuButton
        type="button"
        aria-label="Task Atrium"
        tooltip="Task Atrium"
        size="sm"
        className="gap-2 px-2 py-1.5 text-muted-foreground/70 hover:bg-accent hover:text-foreground group-data-[collapsible=icon]:justify-center"
        onClick={() => {
          open();
          if (isMobile) setOpenMobile(false);
        }}
      >
        <LayoutDashboardIcon className="size-3.5" />
        <span className="group-data-[collapsible=icon]:hidden">Task Atrium</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
