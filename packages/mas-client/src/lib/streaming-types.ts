/**
 * NDJSON stream event types from MAS session.subscribe endpoint
 */
export type StreamEventType =
  | 'heartbeat'
  | 'complete'
  | 'stream_end'
  | 'stream_error'
  | 'approval_required'
  | 'llm_token'
  | 'tool_calling'
  | 'tool_result'
  | 'workplan_snapshot'
  | 'status';

export interface StreamEvent {
  type: StreamEventType;
  node?: string;
  display_name?: string;
  execution_id?: string;
  chunk?: string;
  state?: {
    user_prompt?: string;
    messages?: unknown[];
    output?: string;
  };
  error?: string;
  // Approval fields
  request_id?: string;
  approval_type?: string;
  tool_name?: string;
  tool_args?: Record<string, unknown>;
  tool_description?: string;
  reasoning?: string;
  // `status` fields — human-readable progress narration surfaced by an agent
  // node while it works (e.g. "Checking latest RHEL 9 CVEs..."), meant to
  // back a "Thinking" toggle in a host UI rather than the final answer.
  message?: string;
}

export const isEmpty = (value: unknown): boolean => {
  if (value == null) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
};

export const isString = (value: unknown): value is string => {
  return typeof value === 'string';
};
