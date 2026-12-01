export type IntegrationTarget = "x-brain" | "alpha-x";
export type IntegrationKind = "published" | "local";
export interface IntegrationBinding {
  kind: IntegrationKind;
  sourceId: string;
  target: IntegrationTarget;
  enabled: boolean;
  available: boolean;
  status: string;
  appId: string;
  displayMode: "iframe" | "external";
  targetUrl: string | null;
}
export interface IntegrationBindings {
  configured: boolean;
  items: IntegrationBinding[];
  observedAt?: string;
}
