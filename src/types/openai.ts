// Wire types for OpenAI-compatible v1 endpoints (/v1/chat/completions, /v1/models).

export type OpenAIFinishReason = "stop" | "length" | "tool_calls" | "content_filter" | null;
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export type ChatMessageContentPartText = {
  type: "text";
  text: string;
};

export type ChatMessageContentPartImage = {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "auto" | "low" | "high";
  };
};

export type ChatMessageContentPart = ChatMessageContentPartText | ChatMessageContentPartImage;

export type ToolCallFunction = {
  name: string;
  arguments: string;
};

export type ToolCall = {
  id: string;
  type: "function";
  function: ToolCallFunction;
};

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ChatMessageContentPart[];
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
};

export type ChatCompletionTool = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
};

export type ChatResponseFormat = {
  type: "text" | "json_object" | "json_schema";
  json_schema?: unknown;
};

export type ChatCompletionUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

export type ChatCompletionRequest = {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  stop?: string | string[];
  presence_penalty?: number;
  frequency_penalty?: number;
  tools?: ChatCompletionTool[];
  tool_choice?: string | Record<string, unknown>;
  response_format?: ChatResponseFormat;
  user?: string;
  reasoning_effort?: ReasoningEffort;
  // EdgeRouter routing & preprocessing extensions
  routing_strategy?: string;
  output_style?: string;
  enable_search?: boolean;
  search_provider?: string;
  fallbacks?: string[];
  compression?: boolean;
};

export type ChatCompletionChoice = {
  index: number;
  message: {
    role: "assistant";
    content: string | null;
    tool_calls?: ToolCall[];
  };
  finish_reason: OpenAIFinishReason;
};

export type ChatCompletionResponse = {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage?: ChatCompletionUsage;
  system_fingerprint?: string;
};

export type ChatCompletionToolCallDelta = {
  index: number;
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
};

export type ChatCompletionChunkChoice = {
  index: number;
  delta: {
    role?: "assistant";
    content?: string | null;
    tool_calls?: ChatCompletionToolCallDelta[];
  };
  finish_reason: OpenAIFinishReason;
};

export type ChatCompletionChunk = {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: ChatCompletionChunkChoice[];
  usage?: ChatCompletionUsage;
};

export type ModelPricingSummary = {
  input_per_million?: number;
  output_per_million?: number;
  free_tier?: boolean;
};

export type ModelInfo = {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
  permission?: unknown[];
  root?: string;
  parent?: string | null;
  pricing?: ModelPricingSummary;
  context_length?: number;
  provider?: string;
};

export type ModelsResponse = {
  object: "list";
  data: ModelInfo[];
};
