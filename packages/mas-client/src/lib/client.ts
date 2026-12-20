import { MASClientConfig, RequestOptions } from './interfaces';
import {
  IAIClient,
  AIClientError,
  ISendMessageOptions,
  IMessageResponse,
  IFetchFunction,
  IRequestOptions,
  IConversationHistoryResponse,
  IConversation,
  IInitErrorResponse,
  ClientInitLimitation,
} from '@redhat-cloud-services/ai-client-common';
import {
  CreateSessionRequest,
  SubmitSessionRequest,
  SubmitSessionResponse,
  SessionChatResponse,
  SessionListItem,
  StreamStatusResponse,
  CancelSessionResponse,
  HealthCheckResponse,
  MASAdditionalAttributes,
  ChatMessage,
} from './types';
import {
  InteractionReply,
  ReplyToInteractionResponse,
  SessionInteractionEvent,
} from './widget-types';
import { DefaultStreamingHandler } from './default-streaming-handler';

/**
 * Multi-Agent System (MAS) API Client
 *
 * TypeScript client for the MAS session-based API with NDJSON streaming support.
 * Uses a predefined blueprintId to create sessions and interact with agent workflows.
 */
export class MASClient implements IAIClient<MASAdditionalAttributes> {
  private readonly baseUrl: string;
  private readonly fetchFunction: IFetchFunction;
  private readonly blueprintId: string;
  private readonly metadata?: Record<string, unknown>;
  private readonly hitlEnabled?: boolean;

  constructor(config: MASClientConfig) {
    this.baseUrl = config.baseUrl;
    this.blueprintId = config.blueprintId;
    this.metadata = config.metadata;
    this.hitlEnabled = config.hitlEnabled;
    this.fetchFunction =
      config.fetchFunction || ((input, init) => fetch(input, init));
  }

  private async makeRequest<T>(
    path: string,
    options: RequestInit & RequestOptions = {}
  ): Promise<T> {
    const { headers: customHeaders, signal, ...fetchOptions } = options;

    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(customHeaders as Record<string, string>),
    };

    try {
      const response = await this.fetchFunction(url, {
        ...fetchOptions,
        headers,
        signal,
      });

      if (!response || !response.ok) {
        await this.handleErrorResponse(response);
      }

      return await response.json();
    } catch (error) {
      throw error;
    }
  }

  private async handleErrorResponse(response: Response | null): Promise<never> {
    let errorData: unknown;
    try {
      if (response) {
        errorData = await response.json();
      } else {
        errorData = 'Unknown error';
      }
    } catch {
      errorData = response ? await response.text() : 'Unknown error';
    }

    const errorMessage =
      typeof errorData === 'object' &&
      errorData !== null &&
      'error' in errorData
        ? (errorData as { error: string }).error
        : 'Request failed';

    throw new AIClientError(
      response ? response.status : 500,
      response ? response.statusText : 'Internal Server Error',
      response
        ? `API request failed: ${response.status} - ${errorMessage}`
        : 'Network error occurred',
      errorData
    );
  }

  // --- IAIClient interface implementation ---

  async init(): Promise<{
    conversations: IConversation[];
    limitation?: ClientInitLimitation;
  }> {
    try {
      await this.healthCheck();
      const sessions = await this.listSessions();

      const conversations: IConversation[] = sessions.map((session) => ({
        id: session.session_id,
        title:
          (session.metadata?.['title'] as string) ||
          `Session ${session.session_id.slice(0, 8)}`,
        locked: false,
        createdAt: new Date(session.started_at),
      }));

      return { conversations };
    } catch (error) {
      console.error('MAS Client initialization failed:', error);
      const errorResponse: IInitErrorResponse = {
        message:
          error instanceof AIClientError
            ? error.message
            : error instanceof Error
            ? error.message
            : 'Unknown error occurred',
        status: error instanceof AIClientError ? error.status : 500,
      };
      throw errorResponse;
    }
  }

  async createNewConversation(): Promise<IConversation> {
    const sessionId = await this.createSession({
      blueprintId: this.blueprintId,
      metadata: this.metadata,
      hitlEnabled: this.hitlEnabled,
    });

    return {
      id: sessionId,
      title: 'New Conversation',
      locked: false,
      createdAt: new Date(),
    };
  }

  async sendMessage(
    conversationId: string,
    message: string,
    options?: ISendMessageOptions
  ): Promise<IMessageResponse<MASAdditionalAttributes>> {
    if (options?.stream) {
      // Step 1: Submit message, forwarding caller headers + signal
      await this.submitSession(
        {
          sessionId: conversationId,
          inputs: { user_prompt: message },
          scope: 'public',
        },
        { signal: options.signal, headers: options.headers }
      );

      // Step 2: Subscribe to NDJSON stream, capped at 1 hour
      const ONE_HOUR_MS = 60 * 60 * 1000;
      const timeoutSignal = AbortSignal.timeout(ONE_HOUR_MS);
      const signal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

      // When the stream is aborted (user cancel or timeout), tell the backend to stop.
      // cancelSession must not reuse the already-aborted signal.
      // addEventListener only fires on the abort transition — check upfront for pre-aborted signals.
      const onAbort = () => {
        this.cancelSession(conversationId).catch(() => {});
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const subscribeUrl = `${this.baseUrl}/api/sessions/session.subscribe?sessionId=${conversationId}`;
      const response = await this.fetchFunction(subscribeUrl, {
        method: 'GET',
        headers: {
          ...(options.headers as Record<string, string>),
          Accept: 'application/x-ndjson',
        },
        signal,
      });

      if (!response.ok) {
        return this.handleErrorResponse(response);
      }

      if (!response.body) {
        throw new Error('Response body is null from subscribe endpoint');
      }

      const messageId = crypto.randomUUID();
      const handleChunk = options?.handleChunk || (() => {});
      const handler = new DefaultStreamingHandler(
        response,
        conversationId,
        messageId,
        handleChunk,
        this.getChatState.bind(this)
      );

      return await handler.getResult();
    } else {
      throw new Error(
        'Non-streaming sendMessage is not supported in MASClient'
      );
    }
  }

  async getConversationHistory(
    conversationId: string,
    options?: IRequestOptions
  ): Promise<IConversationHistoryResponse<MASAdditionalAttributes>> {
    const chatState = await this.getChatState(conversationId, options);

    if (!chatState.messages || chatState.messages.length === 0) {
      return null;
    }

    // The Astro conversation-history contract (shared with ARH) is one entry
    // per Q&A exchange, carrying both `input` and `answer`. MAS's
    // session.chat.get instead returns a flat list of individual role turns
    // (one object per user message, one per assistant message), so adjacent
    // user/assistant turns are paired here into a single exchange entry -
    // otherwise each turn becomes its own half-empty entry and the shared
    // state manager renders two bogus blank messages per real exchange.
    const exchanges: { input: string; answer: string; messageId: string }[] =
      [];
    let pendingUser: ChatMessage | null = null;

    const pushExchange = (input: string, answer: string, msg: ChatMessage) => {
      exchanges.push({
        input,
        answer,
        messageId: msg.metadata?.['execution_id'] as string,
      });
    };

    for (const msg of chatState.messages) {
      if (msg.role === 'user') {
        // An unanswered user turn (e.g. the session was cancelled before a
        // reply arrived) still needs its own entry.
        if (pendingUser) {
          pushExchange(pendingUser.content, '', pendingUser);
        }
        pendingUser = msg;
      } else if (msg.role === 'assistant') {
        pushExchange(pendingUser?.content ?? '', msg.content, msg);
        pendingUser = null;
      }
      // 'system' / 'tool' turns aren't conversational Q&A content and are
      // skipped - they don't map onto the input/answer contract.
    }

    if (pendingUser) {
      pushExchange(pendingUser.content, '', pendingUser);
    }

    if (exchanges.length === 0) {
      return null;
    }

    return exchanges.map((exchange) => ({
      input: exchange.input,
      answer: exchange.answer,
      message_id: exchange.messageId,
      conversationId,
      date: new Date(),
      additionalAttributes: {
        output: chatState.output,
        status: chatState.status,
      },
    }));
  }

  async healthCheck(options?: RequestOptions): Promise<HealthCheckResponse> {
    return this.makeRequest<HealthCheckResponse>('/api/health/', {
      method: 'GET',
      ...options,
    });
  }

  async deleteConversation(sessionId: string): Promise<unknown> {
    return this.deleteSession(sessionId);
  }

  // --- MAS-specific methods ---

  async createSession(request: CreateSessionRequest): Promise<string> {
    return this.makeRequest<string>('/api/sessions/user.session.create', {
      method: 'POST',
      body: JSON.stringify(request),
    });
  }

  async submitSession(
    request: SubmitSessionRequest,
    options?: RequestOptions
  ): Promise<SubmitSessionResponse> {
    return this.makeRequest<SubmitSessionResponse>(
      '/api/sessions/user.session.submit',
      {
        method: 'POST',
        body: JSON.stringify(request),
        ...options,
      }
    );
  }

  async getChatState(
    sessionId: string,
    options?: RequestOptions
  ): Promise<SessionChatResponse> {
    return this.makeRequest<SessionChatResponse>(
      `/api/sessions/session.chat.get?sessionId=${sessionId}`,
      {
        method: 'GET',
        ...options,
      }
    );
  }

  async listSessions(options?: RequestOptions): Promise<SessionListItem[]> {
    return this.makeRequest<SessionListItem[]>(
      '/api/sessions/session.user.list',
      {
        method: 'GET',
        ...options,
      }
    );
  }

  async deleteSession(
    sessionId: string,
    options?: RequestOptions
  ): Promise<{ success: boolean }> {
    return this.makeRequest<{ success: boolean }>(
      `/api/sessions/session.delete?sessionId=${sessionId}`,
      {
        method: 'DELETE',
        ...options,
      }
    );
  }

  async cancelSession(
    sessionId: string,
    options?: RequestOptions
  ): Promise<CancelSessionResponse> {
    return this.makeRequest<CancelSessionResponse>(
      '/api/sessions/session.cancel',
      {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
        ...options,
      }
    );
  }

  async getStreamStatus(
    sessionId: string,
    options?: RequestOptions
  ): Promise<StreamStatusResponse> {
    return this.makeRequest<StreamStatusResponse>(
      `/api/sessions/session.stream.status?sessionId=${sessionId}`,
      {
        method: 'GET',
        ...options,
      }
    );
  }

  // --- Widget / HITL interaction methods ---

  /**
   * Fetches the latest widget and interaction state for a session.
   *
   * Returns the most recent saved state per display widget or pending/resolved
   * interaction — not an ordered event history. Use after a reconnect, page
   * refresh, or once a session reaches a terminal status to restore widget
   * display state that the live stream may have missed.
   *
   * Omitting `executionId` selects the session's current run; pass it
   * explicitly (one call per turn) when restoring a session that may span
   * several conversation turns, so widgets from one turn don't leak onto
   * another.
   */
  async getSessionInteractions(
    sessionId: string,
    executionId?: string,
    options?: RequestOptions
  ): Promise<SessionInteractionEvent[]> {
    const params = new URLSearchParams({ sessionId });
    if (executionId) {
      params.set('executionId', executionId);
    }
    const result = await this.makeRequest<SessionInteractionEvent[]>(
      `/api/sessions/session.interactions?${params.toString()}`,
      {
        method: 'GET',
        ...options,
      }
    );
    return Array.isArray(result) ? result : [];
  }

  /**
   * Submits a human answer for a pending HITL interaction, unblocking the
   * agent that is waiting on it.
   *
   * Replies are idempotent while the execution still accepts them — retrying
   * with the exact same body on a network error/5xx is safe. A 409 means the
   * answer was invalid, the request is stale/resolved, or the execution
   * ended; callers should refetch saved state via `getSessionInteractions`
   * rather than retry blindly.
   */
  async replyToInteraction(
    reply: InteractionReply,
    options?: RequestOptions
  ): Promise<ReplyToInteractionResponse> {
    return this.makeRequest<ReplyToInteractionResponse>(
      '/api/sessions/session.interaction.reply',
      {
        method: 'POST',
        body: JSON.stringify(reply),
        ...options,
      }
    );
  }

  private async pollForCompletion(
    sessionId: string,
    intervalMs = 2000
  ): Promise<SessionChatResponse> {
    const terminalStatuses = ['COMPLETED', 'FAILED', 'CANCELLED'];

    while (true) {
      const chatState = await this.getChatState(sessionId);
      if (terminalStatuses.includes(chatState.status)) {
        return chatState;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}
