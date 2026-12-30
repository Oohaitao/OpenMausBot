import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { TelegramStatus } from "../shared/telegram.ts";
import type { RouteContext } from "./routes/pass.ts";
import type { Message } from "./store.ts";
import { liveParts, mandateNoticeReceipt, queuedDelivery, readyPart, shortMandateNotice } from "./telegram-outbox.ts";
import type { Delivery } from "./telegram-store.ts";

it("checks the entire mandate notice identity before lookup, never falling back to a second sender",()=>{
  const d:Delivery={kind:"notice",part:0,threadId:"",key:"k",chatId:7,topicId:1,messageId:"mandate-v",
    version:"v1",status:"sent",telegramId:13,recordRef:"mandate/m/v"};
  const channel={account:5,chat:7,topic:1,title:"Owner"};
  const check=(...deliveries:Delivery[])=>mandateNoticeReceipt([{id:5,deliveries}],channel,d.messageId,"m/v");
  expect(check()).toEqual({status:"absent"});
  expect(check(d)).toEqual({status:"sent",message:13});
  expect(check({...d,status:"pending",telegramId:undefined})).toEqual({status:"pending"});
  for(const patch of [{topicId:2},{chatId:9},{part:1},{recordRef:"mandate/m/u"},{kind:"text" as const},{telegramId:0},{telegramId:undefined}])
    expect(check({...d,...patch})).toEqual({status:"unknown"});
  expect(check(d,d)).toEqual({status:"unknown"});
  expect(mandateNoticeReceipt([{id:6,deliveries:[d]}],channel,d.messageId,"m/v")).toEqual({status:"unknown"});
  expect(shortMandateNotice("复核结果已保存")).toBe(true);
  expect(shortMandateNotice("")).toBe(false);
  expect(shortMandateNotice("📈".repeat(2049))).toBe(false);
});

it("quarantines the old live queue and requires every private part before confirming delivery",()=>{
  const old:Delivery={kind:"notice",threadId:"",key:"k",messageId:"live-1-1",chatId:7,part:0,status:"pending",version:"v"};
  expect(queuedDelivery(old)).toBe(false);
  expect(queuedDelivery({...old,messageId:"live-pause-2"})).toBe(true);
  const first:Delivery={...old,recordRef:"live/m",live:{account:1,owner:7,agent:"vp",parts:2},telegramId:10,status:"sent"};
  const second={...first,part:1,telegramId:11};
  expect(liveParts([first])).toBeUndefined();
  expect(liveParts([second,second])).toBeUndefined();
  expect(liveParts([first,{...second,chatId:-7}])).toBeUndefined();
  expect(liveParts([first,{...second,telegramId:undefined}])).toBeUndefined();
  expect(liveParts([first,{...second,status:"unknown"}])?.status).toBe("unknown");
  const next={...second,status:"pending" as const};
  expect(readyPart(next,[first,next])).toBe(true);
  for(const status of ["failed","unknown","pending","sending"] as const)
    expect(readyPart(next,[{...first,status},next])).toBe(false);
  expect(liveParts([first,second])).toEqual({status:"sent",message:11});
});

it("recognizes a turn that failed before its first word, without retrying a failed step or a later success", async () => {
  const { telegramRequest, telegramFailure } = await import("./telegram-outbox.ts");
  const { failedTurnTool } = await import("../shared/failed-turn.ts");
  const path: Message[] = [
    { id: "q", role: "user", kind: "text", text: "question", at: 1 },
    { id: "step", role: "bot", kind: "activity", tool: { name: "read", ok: false }, at: 2 },
  ];
  expect(telegramRequest(path).failed).toBe(false);
  const tool = failedTurnTool("private provider message", { limitResetsAt: Date.now() + 3600000 });
  path.push({ id: "error", role: "bot", kind: "activity", tool, at: 3 }, { id: "receipt", role: "bot", kind: "digest", at: 4 });
  const request = telegramRequest(path);
  expect(request.failed).toBe(true);
  expect(telegramFailure(request.error)).toContain("/retry");
  expect(telegramFailure(request.error)).not.toContain("private provider message");
  path.push({ id: "answer", role: "bot", kind: "text", text: "done", turnSucceeded: true, at: 5 });
  expect(telegramRequest(path).failed).toBe(false);
});

it("binds the investment bot to its owner, receives direct follow-ups and keeps emergency alerts with the chief",async()=>{
  const home=mkdtempSync(join(tmpdir(),"omb-investor-"));
  vi.resetModules();
  vi.stubEnv("HOME",home);vi.stubEnv("USERPROFILE",home);vi.stubEnv("OMB_DATA_DIR",home);
  const {Store}=await import("./store.ts");
  const {createTelegramHost}=await import("./host/telegram-host.ts");
  const {telegramStore}=await import("./telegram-store.ts");
  const {closeMessageDb}=await import("./message-db.ts");
  const store=new Store(()=>({instanceId:"fixture",model:"local"}));
  const {ROLE_IDS}=await import("./agency/role-bindings.ts");
  const create=(id:string,name:string,section?:string)=>store.createBot({name,section},{seedMessages:false,id});
  const chief=create(ROLE_IDS.vp,"VP"),investor=create(ROLE_IDS.investChief,"Lead","投资部"),
    other=create(ROLE_IDS.intelSpecialist,"投资负责人","投资部"),engineer=create(ROLE_IDS.engChief,"Ops","工程运维部");
  for(const b of [chief,investor,engineer])store.setChiefOfStaff(b.id);
  chief.managedSections=["投资部","工程运维部"];
  const owner=42,manager=1234500,member=manager+1;
  const accounts=[chief,investor,other].map((bot,i)=>({
    id:manager+i,agentId:bot.id,ownerId:owner,enabled:true,offset:0,since:0,username:"bot"+i,
    managedBy:i?manager:undefined,web:"https://test.invalid",token:(manager+i)+":"+"a".repeat(35),
    chats:i===1?[]:[{chatId:owner,title:"本人",group:false,since:0,target:{agentId:bot.id,threadId:bot.threadId}}],
    deliveries:[],
  }));
  telegramStore(home).save(accounts);
  const sent:{bot:number;text:string}[]=[];
  const mandate=vi.fn(async(_input:import("./agency/index.ts").Incoming)=>({text:"已定位原件",reference:"m/v"}));
  const send=vi.fn(async({threadId,text,sendId,sender}:import('./direct-send.ts').DirectSendInput)=>({
    ok:true as const, threadId,
    message:store.appendMessage(threadId,{kind:"text",role:"user",text,sendId,sender})
  }));
  const inbound=(id:number,text:string,user=owner)=>({update_id:id,message:{message_id:id,text,date:Math.floor(Date.now()/1000),
    from:{id:user,first_name:"User",is_bot:false},chat:{id:user,type:"private"}}});
  let reply!:(r:Response)=>void;
  const ok=(result:unknown)=>Response.json({ok:true,result});
  const host=createTelegramHost({dataDir:home,store,available:()=>true,owner:()=>true,claim:()=>()=>{},userName:()=>"me",
    busy:()=>false,stop:vi.fn(),model:vi.fn(),retry:vi.fn(),room:{send:vi.fn(),stop:vi.fn()},mandate,send,
    async request(url,init){
      const method=String(url).split("/").at(-1),a=accounts.find(c=>String(url).includes(c.token))!;
      const body=JSON.parse(String(init?.body));
      if(method==="getMe")return ok({id:a.id,username:a.username,first_name:"Test",is_bot:true});
      if(method==="getWebhookInfo")return ok({url:""});
      if(method==="getUpdates"){
        if(a.id===member && !body.offset)return ok([inbound(1,"/start",77),inbound(2,"/start")]);
        return new Promise<Response>((resolve,reject)=>{
          if(a.id===member)reply=resolve;
          init?.signal?.addEventListener("abort",()=>reject(new Error("stop")));
        });
      }
      if(method!=="sendMessage" || body.chat_id!==owner)throw new Error("wrong endpoint");
      sent.push({bot:a.id,text:body.text});
      return ok({message_id:sent.length+20});
    }});
  try {
    host.start();
    expect(host.repairHost.team()).toEqual({chief:chief.id,engineer:engineer.id});
    await vi.waitFor(()=>expect(sent[0]).toEqual({bot:member,text:expect.stringContaining("我是投资负责人")}));
    const target=host.channels().find(c=>c.investmentAgent===investor.id)!;
    expect(target).toMatchObject({account:member,manager,chat:owner});
    expect(host.channels().length).toBe(2);
    expect(host.mandateNotice(target,"mandate-v","m/v","投资简报")?.status).toBe("pending");
    await vi.waitFor(()=>expect(sent[1]).toMatchObject({bot:member,text:"投资简报"}),{timeout:3000});
    const msg=inbound(3,"为什么");
    reply(ok([{...msg,message:{...msg.message,reply_to_message:{message_id:22,text:"投资简报"}}},inbound(4,"交易名单"),
      inbound(5,"为什么改主意了？"),inbound(6,"以后先说明证据缺口"),inbound(7,"单次观察：核实 BTC 风险"),
      inbound(8,"这不是本人",77),{...msg,update_id:9,message:{...msg.message,message_id:9,text:"forward",forward_origin:{type:"user"}}},inbound(10,"/trade 研究 ETH") ]));
    await vi.waitFor(()=>expect(mandate).toHaveBeenCalledTimes(4));
    expect(mandate.mock.calls[0][0]).toMatchObject({channel:target,reference:"m/v",text:"为什么"});
    expect(mandate.mock.calls[1][0]).toMatchObject({channel:target,text:"投资 交易名单"});
    expect(mandate.mock.calls[2][0].text).toBe("投资 单次观察：核实 BTC 风险");
    expect(mandate.mock.calls[3][0].text).toBe("投资 研究 ETH");
    expect(send.mock.calls.map(([x])=>x.text)).toEqual(["为什么改主意了？","以后先说明证据缺口","forward"]);
    const {ownersOwnAsk}=await import("./memory-forget.ts");
    const thread=send.mock.calls[0][0].threadId;
    expect(store.botByThread(thread)?.id).toBe(investor.id);
    const path=store.activePath(thread);
    expect(ownersOwnAsk(path.slice(0,-1))).toBe(true);
    expect(ownersOwnAsk(path)).toBe(false);
    expect(host.liveNotice("live-wrong","m","不应投递",other.id)).toBeUndefined();
    expect(host.liveNotice("live-wrong","m","不应投递",investor.id,{...target,chat:77})).toBeUndefined();
    expect(host.liveNotice("live-absent","m","不应投递",investor.id)).toBeUndefined();
    expect(host.liveNotice("live-group","m","不应投递",investor.id,{...target,chat:-1})).toBeUndefined();
    expect(host.liveNotice("live-other","m","不应投递",investor.id,{...target,account:123})).toBeUndefined();
    expect(host.liveNotice("live-normal","m","成交摘要",investor.id,target)?.channel).toEqual(target);
    expect(host.liveNotice("live-emergency","m","熔断",undefined,target)?.channel?.account).toBe(manager);
    await vi.waitFor(()=>expect(sent.some(r=>r.bot===manager && r.text==="熔断")).toBe(true));
    expect(host.liveNotice("live-emergency","m",undefined)).toMatchObject({verified:true,status:"sent"});
    expect(host.liveNotice("live-emergency","other",undefined)).toBeUndefined();
    expect(host.liveNotice("live-normal","m","越权重发")).toBeUndefined();
  } finally {host.stop();closeMessageDb();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});}
},10000);

it("keeps one thread after replay, ignores strangers and retries a delivery without running the assistant again", async () => {
  const home = mkdtempSync(join(tmpdir(), "omb-telegram-"));
  vi.resetModules();
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("OMB_DATA_DIR", home);
  const { Store } = await import("./store.ts");
  const { createTelegramHost } = await import("./host/telegram-host.ts");
  const { telegramStore } = await import("./telegram-store.ts");
  const { telegramApi } = await import("./telegram-api.ts");
  const { closeMessageDb } = await import("./message-db.ts");
  const store = new Store(() => ({ instanceId: "fixture", model: "local" }));
  const {ROLE_IDS}=await import("./agency/role-bindings.ts");
  const bot = store.createBot({name:"VP"},{seedMessages:false,id:ROLE_IDS.vp});
  store.setChiefOfStaff(bot.id);
  bot.managedSections=["投资部","工程运维部"];
  const token = "1234567:" + "a".repeat(35);
  const sent: string[] = [];
  const offsets: number[] = [];
  let accepted = 0, lost = true, paired = false, forum = false;
  const item = (id: number, user: number, text: string) => ({
    update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000),
      from: { id: user, first_name: "Test", is_bot: false }, chat: { id: user, type: "private" }, text },
  });
  const host = createTelegramHost({
    dataDir: home, store, available: () => true, owner: () => true, claim: () => () => {}, userName: () => "me",
    busy: () => false, stop: vi.fn(), model: vi.fn(), retry: vi.fn(), room: { send: vi.fn(), stop: vi.fn() },
    async send({ threadId, text, sendId, sender }) {
      accepted++;
      const message = store.appendMessage(threadId, { kind: "text", role: "user", text, sendId, sender });
      store.appendMessage(threadId, { kind: "text", role: "bot", text: "reply", turnTerminal: true });
      return { ok: true, threadId, message };
    },
    async request(url, init) {
      const method = String(url).split("/").pop();
      const ok = (result: unknown) => Response.json({ ok: true, result });
      const body = JSON.parse(String(init?.body));
      if (method === "getMe") return ok({ id: 1234567, is_bot: true, username: "fixtureBot", first_name: "fixture" });
      if (method === "getWebhookInfo") return ok({ url: "" });
      if (method === "createForumTopic") return ok({ message_thread_id: 77 });
      if (method === "getUpdates") {
        offsets.push(body.offset);
        if (!body.offset) return ok([item(1, 42, "/start")]);
        if (body.offset === 2 && paired) return ok([item(2, 98, "ignored"), item(3, 42, "hi"), item(3, 42, "hi")]);
        if (body.offset === 4 && forum) {
          const start = item(4, 42, "/start@fixtureBot");
          return ok([{ ...start, message: { ...start.message, chat: { id: -100888, type: "supergroup", is_forum: true, title: "Workspace" } } }]);
        }
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("stop"))));
      }
      if (method !== "sendMessage") throw new Error("unexpected");
      sent.push(body.text);
      if (lost) { lost = false; throw new Error("outcome unknown"); }
      return ok({ message_id: 10 + sent.length });
    },
  });
  async function config(body?: object) {
    let result!: TelegramStatus;
    await host.route({ path: "/api/telegram", method: body ? "POST" : "GET", res: { setHeader() {} }, readBody: async () => body,
      json: (_: unknown, code: number, data: TelegramStatus) => { expect(code).toBe(200); result = data; } } as unknown as RouteContext);
    expect(JSON.stringify(result)).not.toContain(token);
    return result.connections[0]!;
  }
  const settings = { web: "https://fixture.invalid", agentId: bot.id };
  try {
    host.start();
    await config({ action: "connect", token, ...settings });
    await vi.waitFor(async () => expect((await config()).candidate?.id).toBe(42));
    paired = true;
    const active = await config({ action: "settings", id: 1234567, ownerId: 42, enabled: true, ...settings });
    const threadId = active.chats[0]!.target!.threadId;
    await vi.waitFor(async () => expect((await config()).issues[0]?.unknown).toBe(true));
    expect(accepted).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("reply");
    const {ownersOwnAsk}=await import("./memory-forget.ts");
    expect(ownersOwnAsk(store.activePath(threadId))).toBe(true);
    const channel = host.channels()[0]!;
    const since = Date.now();
    // No delivery has succeeded. Recovery only needs the original online destination.
    expect(host.repairHost.checkDelivery!(since, channel).ok).toBe(true);
    expect(host.repairHost.checkDelivery!(since, { ...channel, chat: 98 }).ok).toBe(false);
    expect(readFileSync(join(home, "telegram.json.enc")).includes(token)).toBe(false);
    host.stop();
    expect(host.repairHost.checkDelivery!(since, channel).ok).toBe(false);
    expect(telegramStore(home).load()[0]!.offset).toBe(4);
    host.start();
    await vi.waitFor(() => expect(offsets.at(-1)).toBe(4));
    expect(sent).toHaveLength(1);
    await config({ action: "retry", id: 1234567, key: (await config()).issues[0]!.key });
    store.appendMessage(threadId, { role: "user", kind: "text", text: "web question" });
    await vi.waitFor(() => expect(sent).toHaveLength(3), { timeout: 4500 });
    expect(sent[2]).toBe("Web · me\nweb question");
    expect(accepted).toBe(1);
    expect(store.activePath(threadId).filter(m => m.text === "hi")).toHaveLength(1);
    expect((await config()).chats[0]?.target?.threadId).toBe(threadId);
    host.stop();
    forum = true;
    host.start();
    await vi.waitFor(async () => expect((await config()).chats[1]?.forum).toBe(true));
    expect((await config()).chats[1]?.target).toBeUndefined();
    const topic = (await config({ action: "topic", id: 1234567, chatId: -100888, targetId: bot.id })).chats[2]!;
    expect(topic.topicId).toBe(77);
    expect(topic.target?.agentId).toBe(bot.id);
    expect(topic.target?.threadId).not.toBe(threadId);
    expect(topic.notify).toBe(false);
    expect(host.subscribed(topic.target!.threadId)).toBe(false);
    await config({ action: "bind", id: 1234567, chatId: topic.chatId, topicId: topic.topicId, target: topic.target, notify: true });
    expect(host.subscribed(topic.target!.threadId)).toBe(true);
    expect(host.subscribed(threadId)).toBe(false);
    expect(accepted).toBe(1);

    const edits: number[] = [];
    const peer = telegramApi(token, new AbortController().signal, async (url, init) => {
      expect(String(url).endsWith("/editMessageText")).toBe(true);
      edits.push(JSON.parse(String(init?.body)).message_id);
      if (edits.length === 1) throw new Error("connection lost");
      return Response.json({ ok: false, error_code: 400, description: "message is not modified" }, { status: 400 });
    });
    expect(await peer.send(topic.chatId, topic.topicId, "finished", 51)).toBe(51);
    expect(edits).toEqual([51, 51]);
  } finally {
    host.stop();
    closeMessageDb();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
