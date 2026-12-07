export interface WorkerEnv extends Env {
  OPENROUTER_API_KEY?: string;
}

export interface HealthPayload {
  status: "ok";
  service: string;
  environment: string;
  timestamp: string;
}

export interface ServiceInfoPayload {
  name: string;
  version: string;
  status: "ok";
  endpoints: string[];
}

export interface ErrorPayload {
  error: {
    code: string;
    message: string;
  };
}

export interface ChatMessage {
  role: string;
  content: unknown;
  name?: string;
  tool_call_id?: string;
  tool_calls?: unknown[];
  [key: string]: unknown;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  [key: string]: unknown;
}
