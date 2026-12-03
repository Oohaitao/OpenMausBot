export interface QuantCampaignEvaluation {
  job_id: string;
  validation_job_id: string | null;
  strategy_version_id: string | null;
  evaluation_id: string | null;
  state: string;
  error_code: string | null;
  rejection_reasons: string[] | null;
  name: string | null;
  rank: number | null;
  review: { review_id: string; state: string } | null;
}

export interface QuantCampaign {
  campaign_id: string;
  bot_origin?: {bot_id:string;thread_id:string}|null;
  native: boolean;
  state: string;
  created_at: string | null;
  error_code: string | null;
  planning_batches: number;
  training_jobs: string[];
  topics: { job_id: string; symbol: string; hypothesis: string }[];
  freeze_hash: string | null;
  frozen_count: number;
  excluded: { job_id: string; combination_id?: string; reason?: string; reasons?: string[] }[];
  evaluations: QuantCampaignEvaluation[];
  ranking_claim: string | null;
  independent: false;
}
