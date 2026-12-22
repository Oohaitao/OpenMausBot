import { useEffect, useState } from "react";
import { relayLink,relayEventSource } from "@/lib/relay-server";
import { cloudAsleep,onCloudPower } from "@/lib/cloud-power";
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
      if(controller.signal.aborted || pending || document.hidden)return;
      pending=true;
      clearTimeout(timer);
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
        pending=false;
        if (poll && !controller.signal.aborted) timer = setTimeout(() => void load(true), typeof poll === "number" ? poll : 60_000);
      }
    };
    let pending=false;
    const visible=()=>{if(!document.hidden)void load(true);};
    document.addEventListener("visibilitychange",visible);
    void load(false);
    return () => {
      document.removeEventListener("visibilitychange",visible);
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, poll, requiredLists, revision]);
  return path && result?.path === path ? result : undefined;
}

export function useQuantStream<T>(path:string|null,revision:number) {
  const [result,setResult]=useState<QueryResult<T>>();
  useEffect(()=>{
    if(!path)return;
    let stream:ReturnType<typeof relayEventSource>|EventSource|undefined;
    let timer:ReturnType<typeof setTimeout>|undefined;
    let disposed=false;
    function close(){stream?.close();stream=undefined;clearTimeout(timer);}
    function connect(){
      close();
      if(disposed||document.hidden||cloudAsleep())return;
      const relay=relayLink();
      const current=relay?relayEventSource(relay,path!):new EventSource(path!);
      stream=current;
      current.onmessage=(event:{data:string})=>{
        if(disposed||stream!==current)return;
        const frame=JSON.parse(event.data) as {kind:string;snapshot?:T;changes?:Partial<T>};
        if(frame.snapshot)setResult({path:path!,data:frame.snapshot});
        else if(frame.changes)setResult(previous=>previous?.path===path&&previous.data?
          {path:path!,data:{...previous.data,...frame.changes}}:previous);
        else if(frame.kind==="heartbeat")setResult(previous=>previous?.path===path?{...previous,error:undefined}:previous);
      };
      current.onerror=()=>{
        if(disposed||stream!==current)return;
        close();
        if(disposed)return;
        setResult(previous=>({path:path!,data:previous?.path===path?previous.data:undefined,error:t("quant.unavailable")}));
        if(!document.hidden&&!cloudAsleep())timer=setTimeout(connect,3000);
      };
    }
    document.addEventListener("visibilitychange",connect);
    const unsubscribe=onCloudPower(connect);
    connect();
    return ()=>{disposed=true;close();unsubscribe();document.removeEventListener("visibilitychange",connect);};
  },[path,revision]);
  return path&&result?.path===path?result:undefined;
}
