import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { answerProfessionalQuestion, antigravityProfessionalArgs, antigravityProfessionalSettings, geminiLimitReset, runAntigravityProfessional } from "./antigravity-professional.ts";
import type { ProfessionalInferenceInput } from "../professional-task.ts";
import type { spawnCli, killCliTree } from "../procs.ts";

const request: ProfessionalInferenceInput = {
  model:"gemini-3.8-flash", messages:[{role:"user",content:"fixture only"}],
  responseSchema:{type:"object"},outputReserveTokens:128,outputTokenParameter:"max_tokens",reasoningEffort:"low",
};
const init={event:"init",init:{model:request.model,permission_mode:"strict"}};
const result={event:"result",result:{status:"SUCCESS",num_turns:1,structured_output:{ok:true},usage:{input_tokens:20,output_tokens:10,total_tokens:30}}};

async function run(events: unknown[], code=0, diagnostic?: string) {
  let cwd="", prompt="", argv: string[]=[];
  const kill=vi.fn(async()=>true);
  const spawn=vi.fn((_cli:string,args:string[],options:any)=>{
    argv=args;cwd=options.cwd;
    if (diagnostic) writeFileSync(args[args.indexOf("--log-file")+1]!, diagnostic);
    expect(JSON.parse(readFileSync(args[args.indexOf("--settings")+1],"utf8"))).toEqual(antigravityProfessionalSettings());
    expect(JSON.parse(readFileSync(args[args.indexOf("--json-schema")+1],"utf8"))).toEqual(request.responseSchema);
    const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough()});
    child.stdin.on("data",b=>{prompt+=b.toString()});
    child.stdin.on("end",()=>{
      child.stdout.write(events.map(e=>JSON.stringify(e)).join("\n")+"\n");
      child.emit("close",code);
    });
    return child;
  });
  const reply=await runAntigravityProfessional({spawn:spawn as unknown as typeof spawnCli,kill:kill as unknown as typeof killCliTree,
    cli:"fixture",env:{},request});
  expect(existsSync(cwd)).toBe(false);
  expect(argv).not.toContain("fixture only");
  expect(JSON.parse(prompt).message.content).toContain("fixture only");
  return reply;
}

describe("Antigravity experimental native inference",()=>{
  it("distinguishes exhausted, usable and unconfirmed Gemini quota without a turn", () => {
    const read = (fraction?: number) => geminiLimitReset(JSON.stringify({command:{data:{groups:[{buckets:[
      {id:"gemini-weekly", remaining_fraction:fraction, reset_time:"2030-01-01T00:00:00Z"},
      {id:"gemini-5h", disabled:true, remaining_fraction:0},
      {id:"shared-weekly", remaining_fraction:0},
    ]}]}}}), 1);
    expect(read(0)).toBe(Date.parse("2030-01-01T00:00:00Z"));
    expect(read(0.2)).toBeUndefined();
    expect(() => read()).toThrow("Gemini quota unconfirmed");
  });
  it("continues a confined text question from the transcript alone without reopening a native session", async () => {
    const turn = { threadId: "follow", model: request.model, variant: "low", guestConfined: true,
      professionalQuestion: "UTC?", text: "private host annotation", system: "owner profile",
      transcript: [{ role: "assistant" as const, text: "SGT 05:26:50" }] };
    const run = vi.fn(async (_input: typeof request) => ({ text: '{"answer":"21:26:50"}', usage: { input: 8, output: 3 } }));
    expect(await answerProfessionalQuestion(turn,run)).toEqual({ text: "21:26:50", usage: { input: 8, output: 3 } });
    expect(run.mock.calls[0]![0]).toMatchObject({ model: request.model, reasoningEffort: "low", messages: [
      { role: "system" }, { role: "assistant", content: "SGT 05:26:50" }, { role: "user", content: "UTC?" },
    ] });
    expect(JSON.stringify(run.mock.calls[0])).not.toMatch(/private host|owner profile/);
    await expect(answerProfessionalQuestion({ ...turn, guestConfined: false },run)).rejects.toThrow();
    await expect(answerProfessionalQuestion({ ...turn, professionalQuestion: undefined },run)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
    expect(await answerProfessionalQuestion(turn,async () => ({ text: '{"other":"invalid"}' }))).toMatchObject({ text: "", error: "professional_invalid_json" });
  });
  it("uses exact model, schema and session-only deny rules",()=>{
    const settings=antigravityProfessionalSettings();
    expect(settings.permissions.deny).toEqual(["read_file(*)","write_file(*)","read_url(*)","execute_url(*)","command(*)","unsandboxed(*)","mcp(*)"]);
    expect(antigravityProfessionalArgs(request.model,"schema","settings","low")).toContain("--sandbox");
  });
  it("accepts a successful structured turn without inventing provider identity",async()=>{
    expect(await run([init,{event:"step_update",step_update:{step_type:"agent_response"}},{event:"step_update",step_update:{step_type:"finish"}},result])).toEqual({text:'{"ok":true}',usage:{input:20,output:10},usageScope:'provider_reported_request',providerTurnCount:1});
  });
  it("accepts valid structured output beyond the accounting reserve",async()=>{
    const reply=await run([init,{...result,result:{...result.result,usage:{input_tokens:20,output_tokens:129,total_tokens:149}}}]);
    expect(reply.error).toBeUndefined();
    expect(reply).toMatchObject({text:'{"ok":true}',usage:{input:20,output:129}});
  });
  it.each([
    [[{event:"init",init:{model:"different",permission_mode:"strict"}},result],"professional_native_config_mismatch"],
    [[{event:"init",init:{model:request.model,permission_mode:"auto"}},result],"professional_native_config_mismatch"],
    [[init,{event:"step_update",step_update:{step_type:"tool_call",tool_name:"command"}},result],"professional_native_tool_or_unknown_step"],
    [[init,{event:"step_update",step_update:{step_type:"agent_response",subagent_info:{}}},result],"professional_native_tool_or_unknown_step"],
    [[init,result,result],"professional_native_multiple_results"],
    [[init,{...result,result:{...result.result,usage:undefined}}],"professional_provider_usage_unreported"],
    [[init,{...result,result:{...result.result,usage:{input_tokens:20,output_tokens:10,total_tokens:200}}}],"professional_provider_usage_inconsistent"],
    [[init,{...result,result:{...result.result,structured_output:undefined}}],"professional_invalid_json"],
  ] as const)("rejects invalid native evidence %#",async(events,error)=>{
    const reply=await run([...events]);
    expect(reply.error).toBe(error);
    expect(reply.text).toBe("");
  });
  it("distinguishes rejected tools from unknown events without disclosing stream data",async()=>{
    const tool = await run([init,{event:"step_update",step_update:{step_type:"tool_call",tool_name:"secret_command"}},result]);
    const other = await run([init,{event:"step_update",step_update:{step_type:"private_content"}},result]);
    expect(tool.errorDetail).toContain("工具");
    expect(other.errorDetail).toContain("未知");
    expect(JSON.stringify([tool,other])).not.toMatch(/secret_command|private_content/);
    expect([tool.text,other.text]).toEqual(["",""]);
  });
  it("recognizes a CLI quota failure without accepting a tool step or exposing the log",async()=>{
    const log = "E1219 03:27:53.919367 1 errorreport.go:271] RESOURCE_EXHAUSTED (code 429): private. Resets in 29h2m50s.";
    const now = Date.now();
    const reply = await run([init,{event:"step_update",step_update:{step_type:"unknown"}}],1,log);
    expect(reply).toMatchObject({text:"",error:"professional_usage_limit",limit:"model"});
    expect(reply.limitResetsAt).toBeGreaterThanOrEqual(now + 104570000);
    expect(reply.limitResetsAt).toBeLessThanOrEqual(Date.now() + 104570000);
    expect(JSON.stringify(reply)).not.toContain("private");
    const tool = await run([init,{event:"step_update",step_update:{step_type:"tool_call"}}],1,log);
    expect(tool.error).toBe("professional_native_tool_or_unknown_step");
  });
  it("accepts an actual 1.5.20 two-turn tool-free structured receipt",async()=>{
    const response=await run([init,...["user_input","agent_response","agent_response","agent_response","user_input","agent_response","finish"].map(step_type=>({event:"step_update",step_update:{step_type}})),
      {...result,result:{...result.result,num_turns:2,usage:{input_tokens:11515,output_tokens:26,thinking_tokens:0,cache_read_tokens:7320,total_tokens:11541}}}]);
    expect(response.error).toBeUndefined();
    expect(response.usage).toEqual({input:11515,output:26,cachedInput:7320});
    expect(response.providerTurnCount).toBe(2);
    expect(response.usageScope).toBe("provider_reported_request");
    expect(response.text).toBe('{"ok":true}');
  });
  it("terminates on a reported tool step without waiting for a terminal receipt",async()=>{
    const kill=vi.fn(async()=>true);
    const spawn=vi.fn(()=>{
      const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough()});
      child.stdin.on("data",()=>{});
      child.stdin.on("end",()=>{
        child.stdout.write(JSON.stringify(init)+"\n");
        child.stdout.write(JSON.stringify({event:"step_update",step_update:{step_type:"tool_call",tool_name:"command"}})+"\n");
      });
      return child;
    });
    const reply=await runAntigravityProfessional({spawn:spawn as unknown as typeof spawnCli,
      kill:kill as unknown as typeof killCliTree,cli:"fixture",env:{},request,timeoutMs:5000});
    expect(reply.error).toBe("professional_native_tool_or_unknown_step");
    expect(kill).toHaveBeenCalledTimes(1);
  });
  it("does not accept a success event followed by process failure",async()=>{
    expect((await run([init,result],1)).error).toBe("professional_native_execution_failed");
  });
});
