import { useSyncExternalStore } from "react";
import { hashQuery } from "./location";

type Params = Record<string, string | number | undefined | null>;

function subscribe(change: () => void) {
  window.addEventListener("hashchange", change);
  window.addEventListener("popstate", change);
  window.addEventListener("quant-params", change);
  return () => {
    window.removeEventListener("hashchange", change);
    window.removeEventListener("popstate", change);
    window.removeEventListener("quant-params", change);
  };
}

export function setQuantParams(values: Params, remember = false) {
  const query = hashQuery();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null || value === "") query.delete(key);
    else query.set(key, String(value));
  }
  const url = location.hash.split("?")[0] + (query.size ? "?" + query : "");
  if (url === location.hash) return;
  if (remember) history.pushState(history.state, "", url);
  else history.replaceState(history.state, "", url);
  window.dispatchEvent(new Event("quant-params"));
}

export function useQuantParams() {
  const hash = useSyncExternalStore(subscribe, () => location.hash, () => "");
  return [new URLSearchParams(hash.split("?")[1]), setQuantParams] as const;
}

export const sizes = [5, 10, 20, 50];

export function useRecordPage(prefix: string, onNavigate?: () => void) {
  const [query, update] = useQuantParams();
  const index = prefix + "_page";
  const size = prefix + "_size";
  const selected = prefix + "_id";
  const page = Math.max(0, (Number(query.get(index)) || 1) - 1);
  const requested = Number(query.get(size));
  const pageSize = sizes.includes(requested) ? requested : window.innerWidth < 700 ? 5 : 10;

  function change(values: Params, remember = false) {
    update({ [index]: 1, [selected]: null, ...values }, remember);
    onNavigate?.();
  }
  return {
    page, pageSize, offset: page * pageSize, id: query.get(selected) ?? "", change,
    select: (id: string, remember = false) => update({ [selected]: id }, remember),
    pager: {
      page, pageSize, pageSizes: sizes,
      onPageChange: (next: number) => change({ [index]: next + 1 }),
      onPageSizeChange: (next: number) => change({ [size]: next }),
    },
  };
}

export function localDate(value: number) {
  const date = new Date(value);
  return new Date(value - date.getTimezoneOffset()*60_000).toISOString().slice(0,10);
}
