import type { AgentChoice, Topic } from "../../shared/agency.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { ProfessionalInferenceInput, ProfessionalInferenceResult } from "../professional-task.ts";

export interface Host {
  available(): boolean;
  agents(): AgentChoice[];
  models(): ModelSelection[];
  channels(): Topic[];
  defaults(): { agent: string; model?: ModelSelection; reviewer?: ModelSelection } | undefined;
  infer(agent: string, model: ModelSelection, input: ProfessionalInferenceInput): Promise<ProfessionalInferenceResult>;
  tool<T>(owner: number, name: string, data?: object): Promise<T>;
  notify(topic: Topic, key: string, reference: string, text?: string): { status: string; message?: number } | undefined;
}
