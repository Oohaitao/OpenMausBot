import { type CliEngine } from "../../shared/agent-cli-config.ts";
import type { AgentChoice, InferenceChoice, InvestmentDefaults, Topic, NativeJob, Receipt } from "../../shared/agency.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { ProfessionalInferenceInput, ProfessionalInferenceResult } from "../professional-task.ts";

export type Attribution = {
  drill?:import("../../shared/agency.ts").DrillAttribution;
  mandate?:string; work?:string; question?:string; event:string; trigger:string; receipt:string; thread?:string;
  parent?:string; source?:"api"|"cli";
  sections?:Record<string,number>;
};
export type NativeRequest = {
  id:string; agent:string; executor:string; kind:"cli"|"delegate"; text:string; title:string;
  attribution?:Attribution;
  lookupOnly?:boolean;
  difficulty?:"normal"|"medium"|"complex"; engine?:CliEngine; data?:object;
};
export type NativeOutput = {
  job:NativeJob; actualModel?:string; text?:string; artifacts?:{name:string;body:string}[]; usage?:Receipt["usage"]; error?:string;
  usageStatus?:"complete"|"partial"|"unavailable";
};
export interface Host {
  identity?(id:string):ReturnType<typeof import("../bot-folder.ts").standingIdentity>|undefined;
  experiences?:import("../agent-experience.ts").AgentExperience;
  checkExecution?(agent:string,source:"inference"|"cli",since:number,selection?:ModelSelection,engine?:CliEngine,difficulty?:NativeRequest["difficulty"]):
    Promise<{ok:boolean;summary:string;reading:object}>;
  checkMemory?(m:import("../../shared/agency.ts").Mandate):Promise<{ok:boolean;summary:string;reading:object}>;
  newsLead?():string|undefined;
  investmentLead?():string|undefined;
  investmentOwner?():number|undefined;
  newsReceipts?(owner:number,after?:number):Promise<import("../host/publication-recovery.ts").NewsReadings | undefined>;
  hostRecovery?:import("../host/repair-coordination.ts").HostRecovery;
  repairHost?(): import("./repair.ts").RepairHost | undefined;
  recordSkill?(run:{agent:string;work:string;name:string;hash:string;input:string;start:number;error?:string}):void;
  native?(request:NativeRequest, prior?:NativeJob):Promise<NativeOutput>;
  cli?(agent?:string,difficulty?:NativeRequest["difficulty"]):string[];
  settingsError?():string|undefined;
  available(): boolean;
  canInfer?(agent:string,selection:ModelSelection):boolean;
  agents(): AgentChoice[];
  models(): InferenceChoice[];
  channels(): Topic[];
  defaults(): InvestmentDefaults | undefined;
  infer(agent: string, model: ModelSelection, input: ProfessionalInferenceInput, attribution?:Attribution): Promise<ProfessionalInferenceResult>;
  simulation?(agent:string, mandate:string, revision:number, owner:number): "read"|"trade"|undefined;
  tool<T>(owner: number, name: string, data?: object): Promise<T>;
  liveNotice?(key:string, mandate:string, text:string|undefined, agent?:string, original?:Topic): {status:string; message?:number; channel?:Topic; verified?:boolean}|undefined;
  notify(topic: Topic, key: string, reference: string, text?: string): { status: string; message?: number } | undefined;
}
