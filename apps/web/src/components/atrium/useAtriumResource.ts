import { useEffect, useState } from "react";

// The caller mounts the reader for a single environment or turn. Stop polling
// when the reader closes and ignore any response already in flight.
export function useAtriumResource<T>(load: (signal: AbortSignal) => Promise<T>, refreshMs: number) {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    const refresh = async () => {
      if (signal.aborted || loading || document.visibilityState === "hidden") return;
      loading = true;
      try {
        const result = await load(signal);
        if (!signal.aborted) {
          setData(result);
          setFailed(false);
        }
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        loading = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), refreshMs);
    const refreshOnShow = () => void refresh();
    document.addEventListener("visibilitychange", refreshOnShow);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshOnShow);
    };
  }, [load, refreshMs]);

  return { data, failed };
}
