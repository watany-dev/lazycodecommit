/** Access key id → caller, as the mock tells callers apart. */
export const USERS: Record<string, { readonly arn: string; readonly limited?: boolean }>;

export function startMockServer(gitRoot: string): Promise<{ url: string; close(): void }>;
