// The demo's world: three repositories of a made-up shop, with PRs from teammates
// waiting on "sam" (the caller) and one of sam's own. Everything is fiction; the
// account id is AWS's documentation placeholder.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CodeCommitClient,
  CreatePullRequestCommand,
  CreateRepositoryCommand,
  UpdatePullRequestApprovalStateCommand,
} from "@aws-sdk/client-codecommit";

const ACCOUNT = "123456789012";
const PEOPLE = ["sam", "maya", "omar", "lena", "kenji"];

/** Access key id → caller, for startMockServer's `users`. */
export const DEMO_USERS = Object.fromEntries(
  PEOPLE.map((p) => [`AKID${p.toUpperCase()}`, { arn: `arn:aws:iam::${ACCOUNT}:user/${p}` }]),
);

export const DEMO_REPOS = ["checkout-service", "web-storefront", "infra-platform"];

const HOUR = 3600;

const BASE: Record<string, Record<string, string>> = {
  "checkout-service": {
    "README.md": "# checkout-service\n\nCart, payment capture and refunds for the storefront.\n",
    "package.json": `{\n  "name": "checkout-service",\n  "private": true,\n  "type": "module"\n}\n`,
    "src/payments/capture.ts": `import { gateway } from "./gateway";
import type { Order } from "../orders";

export async function capturePayment(order: Order) {
  const result = await gateway.capture({
    amount: order.total,
    currency: order.currency,
    reference: order.id,
  });
  if (result.status !== "captured") {
    throw new Error(\`capture failed for \${order.id}: \${result.status}\`);
  }
  return result;
}
`,
    "src/payments/gateway.ts": `export const gateway = {
  async capture(_req: { amount: number; currency: string; reference: string }) {
    return { status: "captured" as const, id: "pay_0001" };
  },
};
`,
    "src/orders.ts": `export interface Order {
  id: string;
  total: number;
  currency: string;
}
`,
  },
  "web-storefront": {
    "README.md": "# web-storefront\n\nThe customer-facing shop.\n",
    "src/components/ProductCard.tsx": `export function ProductCard({ product }) {
  return (
    <article className="card">
      <img src={product.image} alt={product.name} />
      <h3>{product.name}</h3>
    </article>
  );
}
`,
  },
  "infra-platform": {
    "README.md": "# infra-platform\n\nTerraform for the shared AWS platform.\n",
    "envs/staging/rds.tf": `module "orders_db" {
  source         = "../../modules/rds"
  instance_class = "db.t4g.medium"
  storage_gb     = 100
}
`,
  },
};

interface DemoPr {
  repo: string;
  branch: string;
  author: string;
  /** Hours ago. */
  ago: number;
  approvedBy?: string[];
  title: string;
  description: string;
  files: Record<string, string>;
}

const PRS: DemoPr[] = [
  {
    repo: "infra-platform",
    branch: "redis-token-rotation",
    author: "kenji",
    ago: 30,
    title: "Rotate the Redis auth token monthly",
    description: "The token was set by hand in 2024 and never rotated.",
    files: {
      "envs/staging/redis.tf": `resource "aws_secretsmanager_secret_rotation" "redis" {
  secret_id           = aws_secretsmanager_secret.redis.id
  rotation_lambda_arn = module.rotation.arn
  rotation_rules { automatically_after_days = 30 }
}
`,
    },
  },
  {
    repo: "web-storefront",
    branch: "ja-locale",
    author: "sam",
    ago: 8,
    title: "Add a Japanese locale to checkout",
    description: "Strings only; layout changes come in a follow-up.",
    files: {
      "src/locales/ja.json": `{\n  "checkout.title": "ご注文手続き",\n  "checkout.pay": "支払う"\n}\n`,
    },
  },
  {
    repo: "checkout-service",
    branch: "currency-rounding",
    author: "omar",
    ago: 3,
    title: "Round JPY totals to whole yen",
    description: "JPY has no minor unit; the gateway rejects 1200.5.",
    files: {
      "src/orders.ts": `export interface Order {
  id: string;
  total: number;
  currency: string;
}

export const roundTotal = (o: Order) =>
  o.currency === "JPY" ? Math.round(o.total) : Math.round(o.total * 100) / 100;
`,
    },
  },
  {
    repo: "infra-platform",
    branch: "staging-rds-large",
    author: "lena",
    ago: 26,
    title: "Bump staging RDS to db.r7g.large",
    description: "Load tests on staging hit 95% CPU on the orders DB.",
    files: {
      "envs/staging/rds.tf": `module "orders_db" {
  source         = "../../modules/rds"
  instance_class = "db.r7g.large"
  storage_gb     = 200
}
`,
    },
  },
  {
    repo: "checkout-service",
    branch: "refund-idempotency",
    author: "sam",
    ago: 20,
    approvedBy: ["kenji"],
    title: "Add idempotency keys to refunds",
    description: "A retried refund request no longer refunds twice.",
    files: {
      "src/payments/refund.ts": `import { gateway } from "./gateway";

const seen = new Map<string, unknown>();

export async function refund(key: string, paymentId: string, amount: number) {
  if (seen.has(key)) return seen.get(key);
  const result = { paymentId, amount, status: "refunded" };
  seen.set(key, result);
  return result;
}
`,
    },
  },
  {
    repo: "web-storefront",
    branch: "lazy-images",
    author: "omar",
    ago: 5,
    title: "Lazy-load product images",
    description: "Cuts the home page's initial transfer by about 40%.",
    files: {
      "src/components/ProductCard.tsx": `export function ProductCard({ product }) {
  return (
    <article className="card">
      <img src={product.image} alt={product.name} loading="lazy" decoding="async" />
      <h3>{product.name}</h3>
    </article>
  );
}
`,
    },
  },
  {
    repo: "checkout-service",
    branch: "capture-retry",
    author: "maya",
    ago: 2,
    title: "Retry payment capture on timeouts",
    description:
      "The gateway times out a few times a day under load. Retry the capture with\nexponential backoff instead of failing the order.",
    files: {
      "src/payments/capture.ts": `import { gateway } from "./gateway";
import { withRetry } from "./retry";
import type { Order } from "../orders";

export async function capturePayment(order: Order) {
  const result = await withRetry(() => gateway.capture({
    amount: order.total,
    currency: order.currency,
    reference: order.id,
  }));
  if (result.status !== "captured") {
    throw new Error(\`capture failed for \${order.id}: \${result.status}\`);
  }
  return result;
}
`,
      "src/payments/retry.ts": `const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: () => Promise<T>, attempts = 4) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (error) {
      if (i >= attempts || !isTimeout(error)) throw error;
      await sleep(200 * 2 ** i);
    }
  }
}

function isTimeout(error: unknown) {
  return error instanceof Error && error.name === "TimeoutError";
}
`,
    },
  },
];

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** Seeds the mock at `url`, whose bare repositories live under `gitRoot`. */
interface SeedOptions {
  url: string;
  gitRoot: string;
  work: string;
  setLag(seconds: number): void;
}

export async function seed({ url, gitRoot, work, setLag }: SeedOptions) {
  const client = (who: string) =>
    new CodeCommitClient({
      region: "us-east-1",
      endpoint: url,
      credentials: { accessKeyId: `AKID${who.toUpperCase()}`, secretAccessKey: "demo" },
    });
  const at = (hoursAgo: number) => {
    setLag(hoursAgo * HOUR);
    return new Date(Date.now() - hoursAgo * HOUR).toISOString();
  };
  const git = (dir: string, args: string[], who = "sam", date = at(0)) =>
    execFileSync("git", ["-C", dir, ...args], {
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: who,
        GIT_AUTHOR_EMAIL: `${who}@example.com`,
        GIT_COMMITTER_NAME: who,
        GIT_COMMITTER_EMAIL: `${who}@example.com`,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    });

  for (const repo of DEMO_REPOS) {
    at(24 * 30);
    await client("sam").send(new CreateRepositoryCommand({ repositoryName: repo }));
    const dir = join(work, repo);
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q", "-b", "main"]);
    write(dir, BASE[repo] ?? {});
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "Initial commit"], "kenji", at(24 * 30));
    git(dir, ["push", "-q", join(gitRoot, repo), "main"]);
  }

  for (const pr of PRS) {
    const dir = join(work, pr.repo);
    const date = at(pr.ago + 0.5);
    git(dir, ["switch", "-q", "-c", pr.branch, "main"]);
    write(dir, pr.files);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", pr.title], pr.author, date);
    git(dir, ["push", "-q", join(gitRoot, pr.repo), pr.branch]);
    git(dir, ["switch", "-q", "main"]);
    at(pr.ago);
    const { pullRequest } = await client(pr.author).send(
      new CreatePullRequestCommand({
        title: pr.title,
        description: pr.description,
        targets: [
          { repositoryName: pr.repo, sourceReference: pr.branch, destinationReference: "main" },
        ],
      }),
    );
    for (const who of pr.approvedBy ?? []) {
      at(pr.ago - 1);
      await client(who).send(
        new UpdatePullRequestApprovalStateCommand({
          pullRequestId: pullRequest?.pullRequestId,
          revisionId: pullRequest?.revisionId,
          approvalState: "APPROVE",
        }),
      );
    }
  }
  setLag(0);
}
