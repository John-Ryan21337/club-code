import { useEffect, useState } from "react";

// The caller mounts the reader for a single environment or turn. Stop polling
// when the reader closes and ignore any response already in flight.
export function useAtriumResource<T>(load: () => Promise<T>, refreshMs: number) {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let closed = false;
    let loading = false;
    const refresh = async () => {
      if (closed || loading || document.visibilityState === "hidden") return;
      loading = true;
      try {
        const result = await load();
        if (!closed) {
          setData(result);
          setFailed(false);
        }
      } catch {
        if (!closed) setFailed(true);
      } finally {
        loading = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), refreshMs);
    const refreshOnShow = () => void refresh();
    document.addEventListener("visibilitychange", refreshOnShow);
    return () => {
      closed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshOnShow);
    };
  }, [load, refreshMs]);

  return { data, failed };
}
