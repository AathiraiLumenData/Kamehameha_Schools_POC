export interface Column {
  name: string;
  type: string;
}

export interface QueryResult {
  columns: Column[];
  rows: string[][];
  row_count: number;
  truncated: boolean;
}

/** How Claude asked for a result to be charted (the app draws it from the real rows). */
export interface ChartSpec {
  type: "bar" | "grouped_bar" | "stacked_bar" | "line" | "heatmap" | "none";
  orientation?: "vertical" | "horizontal";
  x: string;
  series?: string;
  y: string[];
  unit?: "percent" | "count" | "score" | "currency" | "number";
  title?: string;
  x_label?: string;
  y_label?: string;
  labels?: Record<string, string>;
  sort?: "none" | "asc" | "desc";
  open_chart?: boolean;
}

export interface GenieStatus {
  chart?: ChartSpec;
  /** "check" = Claude's own verification lookup (coverage etc.); not shown as a card. */
  purpose?: "answer" | "check";
  status: string;
  text: string | null;
  description: string | null;
  sql: string | null;
  statement_id: string | null;
  attachment_id: string | null;
  result: QueryResult | null;
  tables_used: string[];
  suggested_questions: string[];
  error: string | null;
}

export interface AskResponse {
  conversation_id: string;
  message_id: string;
}

export interface WebSearch {
  query: string;
  sources: string[];
}

/** Progress events streamed by /api/chat while Claude works. */
export type ChatEvent =
  | { type: "claude"; step: "reading" | "writing" }
  | { type: "genie"; status: string; tables: string[] }
  | { type: "web" };

/** What the working card shows, built up from ChatEvents. */
export interface Progress {
  phase: "reading" | "genie" | "web" | "writing";
  genieStatus: string | null;
  tables: string[];
  usedGenie: boolean;
  usedWeb: boolean;
}

export interface ChatResponse {
  session_id: string;
  answer: string;
  /** Claude asked which meaning the user intends; options are shown as buttons. */
  clarify?: { question: string; options: string[] } | null;
  status: string;
  genie: GenieStatus[];
  web: WebSearch[];
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  chat?: ChatResponse;
  error?: string;
  genieStatus?: GenieStatus;
  startedAt?: number;
  completedAt?: number;
}

export interface Conversation {
  id: string | null;
  title: string;
  messages: Message[];
}

export interface TableInfo {
  name: string;
  type: string;
  column_count: number;
  comment: string;
}

export interface SpaceInfo {
  space_id: string;
  space_name: string;
  description: string;
  catalog: string;
  tables: TableInfo[];
}
