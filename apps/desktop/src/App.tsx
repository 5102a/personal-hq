import ShellWorkbench from "./layout/ShellWorkbench";

/**
 * Renderer root. `main.tsx` creates the shared query client with
 * `createDesktopQueryClient()` and provides it through `QueryClientProvider`;
 * `ShellWorkbench` owns the whole three-column surface, including offline and
 * degraded IPC handling.
 */
export default function App() {
  return <ShellWorkbench />;
}
