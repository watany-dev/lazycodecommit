type Caller = { readonly arn: string; readonly limited?: boolean };

/** Access key id → caller, as the mock tells callers apart. */
export const USERS: Record<string, Caller>;

export function startMockServer(
  gitRoot: string,
  options?: { users?: Record<string, Caller> },
): Promise<{ url: string; close(): void; setLag(seconds: number): void }>;
