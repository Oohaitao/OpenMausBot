import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { api, ApiError, snapshotArrays } from "@/state/api";

type QueryResult<T> = { path: string; data?: T; error?: string };

export function useQuantQuery<T>(path: string | null, revision: number, requiredLists: ReadonlyArray<keyof T>, poll: boolean | number = false) {
  const [result, setResult] = useState<QueryResult<T>>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (background: boolean) => {
      try {
        const value = await api<T>(path, { signal: controller.signal, background, timeoutMs: 40_000 });
        const data = snapshotArrays(value, ...requiredLists);
        if (!controller.signal.aborted) setResult({ path, data });
      } catch (error) {
        if (controller.signal.aborted || (error instanceof ApiError && error.body?.error === "asleep")) return;
        const message = error instanceof ApiError ? error.message : t("quant.unavailable");
        const restricted = error instanceof ApiError && [401, 403, 404].includes(error.status);
        setResult((previous) => ({ path, data: !restricted && previous?.path === path ? previous.data : undefined, error: message }));
      } finally {
        if (poll && !controller.signal.aborted) timer = setTimeout(() => void load(true), typeof poll === "number" ? poll : 60_000);
      }
    };
    void load(false);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, poll, requiredLists, revision]);
  return path && result?.path === path ? result : undefined;
}
